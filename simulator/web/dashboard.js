// Simulator dashboard: draws the venue from /api/state, /api/terrain and /api/field, lets you drag
// devices and change the air and probe, and shows the calibration report. Display only: every
// number comes from the simulator's API.

import { createListenPanel } from '/web/listen.js';

const $ = (id) => document.getElementById(id);

/** Element builder; text children become text nodes (no HTML parsing of API data). */
function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on') && typeof value === 'function') element.addEventListener(key.slice(2), value);
    else if (key === 'class') element.className = value;
    else if (value === true) element.setAttribute(key, '');
    else if (value !== false && value != null) element.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child != null && child !== false) element.append(child instanceof Node ? child : String(child));
  }
  return element;
}

async function api(path, body) {
  const response = await fetch(path, body === undefined ? undefined : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? response.statusText);
  return data;
}

const canvas = $('map');
const context = canvas.getContext('2d');
let state = null;
let terrainImage = null;
let field = null;
let fieldKey = '';
let fieldImage = null;
let selected = '';
let shownPhone = '';
let drag = null;
let settingsBuilt = false;
const listening = createListenPanel({ root: $('listen'), h, api, getState: () => state, onChange: () => draw() });
listening.bindSelected(() => state?.scene.devices.find((device) => device.id === selected));

// ---- geometry ------------------------------------------------------------------------------

function view() {
  const { bounds } = state.scene;
  const scale = canvas.width / (bounds.maxX - bounds.minX);
  return {
    scale,
    toCanvas: (x, y) => [(x - bounds.minX) * scale, (bounds.maxY - y) * scale],
    toWorld: (cx, cy) => [bounds.minX + cx / scale, bounds.maxY - cy / scale],
  };
}

function resizeCanvas() {
  if (!state) return;
  const { bounds } = state.scene;
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.parentElement.clientWidth;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(width * ((bounds.maxY - bounds.minY) / (bounds.maxX - bounds.minX)) * ratio);
  draw();
}

// ---- colour ramps --------------------------------------------------------------------------

function mix(a, b, t) {
  const k = Math.max(0, Math.min(1, t));
  return a.map((value, i) => Math.round(value + (b[i] - value) * k));
}

function ramp(stops, value) {
  for (let i = 1; i < stops.length; i++) {
    if (value <= stops[i][0]) {
      const [v0, c0] = stops[i - 1];
      const [v1, c1] = stops[i];
      return mix(c0, c1, (value - v0) / (v1 - v0));
    }
  }
  return stops.at(-1)[1];
}

const GREEN = [74, 222, 128];
const YELLOW = [251, 191, 36];
const RED = [248, 113, 113];
const BLUE = [96, 165, 250];

const OVERLAYS = {
  spread: {
    color: (f, k) => [...ramp([[0, GREEN], [2, YELLOW], [10, RED]], f.spreadMs[k]), 150],
    legend: 'Sync spread: how far apart the speakers you hear arrive. Green 0 ms · yellow 2 ms · red ≥ 10 ms.',
  },
  echo: {
    color: (f, k) => {
      const db = f.echoDb[k];
      return db < -20 ? [0, 0, 0, 0] : [...ramp([[-20, YELLOW], [0, RED]], db), Math.round(60 + 140 * (db + 20) / 20)];
    },
    legend: 'Echo risk: a copy arriving > 50 ms late within 20 dB of the loudest sound. Yellow −20 dB · red 0 dB.',
  },
  level: {
    color: (f, k) => [...ramp([[50, BLUE], [80, GREEN], [100, YELLOW], [115, RED]], f.levelDb[k]), 140],
    legend: 'Sound level of the music. Blue 50 · green 80 · yellow 100 · red ≥ 115 dB SPL.',
  },
  tone: {
    color: (f, k) => [...ramp([[-30, BLUE], [-12, [148, 163, 184]], [0, GREEN], [12, YELLOW]], f.toneDb[k]), 150],
    legend: 'Tone: treble (8 kHz) minus bass (100 Hz). Blue ≤ −30 dB dull (air, walls, diffraction) · green 0 faithful · yellow ≥ +12 thin (phones play no bass).',
  },
  terrain: { color: null, legend: 'Terrain: contour lines every metre of altitude.' },
};

// ---- offscreen images ------------------------------------------------------------------------

function buildTerrainImage(grid) {
  const { nx, ny, heights } = grid;
  const min = Math.min(...heights);
  const max = Math.max(...heights);
  const image = new ImageData(nx, ny);
  const at = (i, j) => heights[Math.min(ny - 1, Math.max(0, j)) * nx + Math.min(nx - 1, Math.max(0, i))];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const z = at(i, j);
      // Hillshade from the north-west, plus a darker line where a whole metre is crossed.
      const shade = 0.85 + 0.9 * ((at(i - 1, j) - at(i + 1, j)) + (at(i, j + 1) - at(i, j - 1)));
      const contour = Math.floor(z) !== Math.floor(at(i + 1, j)) || Math.floor(z) !== Math.floor(at(i, j + 1));
      const base = mix([22, 48, 34], [112, 98, 64], (z - min) / (max - min || 1));
      const [r, g, b] = base.map((value) => Math.round(value * Math.max(0.5, Math.min(1.4, shade)) * (contour ? 0.7 : 1)));
      const offset = ((ny - 1 - j) * nx + i) * 4; // row 0 of the grid is the south edge
      image.data.set([r, g, b, 255], offset);
    }
  }
  const offscreen = new OffscreenCanvas(nx, ny);
  offscreen.getContext('2d').putImageData(image, 0, 0);
  return offscreen;
}

function buildFieldImage() {
  const overlay = OVERLAYS[$('overlay').value];
  if (!field || !overlay.color) return null;
  const image = new ImageData(field.nx, field.ny);
  for (let j = 0; j < field.ny; j++) {
    for (let i = 0; i < field.nx; i++) {
      const k = j * field.nx + i;
      image.data.set(overlay.color(field, k), ((field.ny - 1 - j) * field.nx + i) * 4);
    }
  }
  const offscreen = new OffscreenCanvas(field.nx, field.ny);
  offscreen.getContext('2d').putImageData(image, 0, 0);
  return offscreen;
}

// ---- drawing -------------------------------------------------------------------------------

const PARTY_COLORS = ['#a78bfa', '#60a5fa', '#f472b6', '#34d399'];

/** Colours of §10 delivery states on the map (relay: playing off the PA's wavefront, P2P §57). */
const DELIVERY_COLORS = { late: '#fb923c', wavefront: '#22d3ee', relay: '#c084fc', infeasible: '#f87171' };

function phoneColor(device) {
  const phone = state.phones[device.id];
  if (!phone?.sessionCode) return '#9794a6';
  if (state.alignment.devices[device.id]?.state === 'rejected') return '#f87171';
  const delivered = state.delivery?.devices[device.id];
  if (delivered && DELIVERY_COLORS[delivered.state]) return DELIVERY_COLORS[delivered.state];
  if (delivered && delivered.freezes > 0) return '#e879f9';
  const party = state.parties.find((entry) => entry.sessionCode === phone.sessionCode);
  if (!party?.booth) return '#60a5fa';
  return phone.sync === 'in_sync' ? '#4ade80' : '#fbbf24';
}

function draw() {
  if (!state) return;
  const { scale, toCanvas } = view();
  const ratio = window.devicePixelRatio || 1;
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingEnabled = true;
  if (terrainImage) context.drawImage(terrainImage, 0, 0, canvas.width, canvas.height);
  if (fieldImage) context.drawImage(fieldImage, 0, 0, canvas.width, canvas.height);
  context.lineCap = 'round';

  if ($('reach').checked) {
    state.parties.forEach((party, index) => {
      const color = PARTY_COLORS[index % PARTY_COLORS.length];
      const members = [{ x: party.x, y: party.y }, ...party.phoneIds.map((id) => state.scene.devices.find((device) => device.id === id))];
      context.fillStyle = `${color}14`;
      context.strokeStyle = `${color}66`;
      context.lineWidth = 1 * ratio;
      for (const member of members) {
        const [cx, cy] = toCanvas(member.x, member.y);
        context.beginPath();
        context.arc(cx, cy, state.scene.reachMeters * scale, 0, 2 * Math.PI);
        context.fill();
        context.stroke();
      }
    });
  }

  if ($('arrows').checked && field) {
    context.strokeStyle = 'rgba(255,255,255,0.55)';
    context.lineWidth = 1.2 * ratio;
    const step = 5;
    for (let j = 2; j < field.ny; j += step) {
      for (let i = 2; i < field.nx; i += step) {
        const k = j * field.nx + i;
        const x = field.bounds.minX + ((i + 0.5) / field.nx) * (field.bounds.maxX - field.bounds.minX);
        const y = field.bounds.minY + ((j + 0.5) / field.ny) * (field.bounds.maxY - field.bounds.minY);
        const [cx, cy] = toCanvas(x, y);
        const angle = (field.directionDeg[k] * Math.PI) / 180;
        const length = 9 * ratio;
        const tx = cx + Math.sin(angle) * length;
        const ty = cy - Math.cos(angle) * length;
        // The arrow points towards where the loudest sound comes from.
        context.beginPath();
        context.moveTo(cx, cy);
        context.lineTo(tx, ty);
        context.moveTo(tx, ty);
        context.lineTo(tx - Math.sin(angle - 0.5) * 4 * ratio, ty + Math.cos(angle - 0.5) * 4 * ratio);
        context.moveTo(tx, ty);
        context.lineTo(tx - Math.sin(angle + 0.5) * 4 * ratio, ty + Math.cos(angle + 0.5) * 4 * ratio);
        context.stroke();
      }
    }
  }

  if ($('mesh').checked && state.delivery) {
    // Bluetooth links between phones (and the DJ laptop by the PA): the §10.4 mesh.
    const pa = state.scene.devices.find((device) => device.kind === 'pa');
    const at = (id) => (id === 'host' ? pa && { x: pa.x + (pa.mic?.dx ?? 0), y: pa.y + (pa.mic?.dy ?? 0) } : state.scene.devices.find((device) => device.id === id));
    context.strokeStyle = 'rgba(56, 189, 248, 0.55)';
    context.lineWidth = 1 * ratio;
    context.beginPath();
    for (const [a, b] of state.delivery.links) {
      const from = at(a);
      const to = at(b);
      if (!from || !to) continue;
      context.moveTo(...toCanvas(from.x, from.y));
      context.lineTo(...toCanvas(to.x, to.y));
    }
    context.stroke();
  }

  context.font = `${11 * ratio}px -apple-system, sans-serif`;
  for (const cell of state.scene.network.cells) {
    const [cx, cy] = toCanvas(cell.x, cell.y);
    context.strokeStyle = '#fde68a';
    context.lineWidth = 1.5 * ratio;
    context.beginPath();
    context.moveTo(cx, cy - 10 * ratio);
    context.lineTo(cx - 6 * ratio, cy + 8 * ratio);
    context.moveTo(cx, cy - 10 * ratio);
    context.lineTo(cx + 6 * ratio, cy + 8 * ratio);
    context.stroke();
    context.fillStyle = '#fde68a';
    context.fillText(cell.name, cx + 9 * ratio, cy + 4 * ratio);
  }
  for (const structure of state.scene.structures) {
    const points = structure.footprint.map((point) => toCanvas(point.x, point.y));
    context.beginPath();
    points.forEach(([x, y], index) => (index ? context.lineTo(x, y) : context.moveTo(x, y)));
    if (structure.kind === 'building') {
      context.closePath();
      context.fillStyle = 'rgba(148, 163, 184, 0.55)';
      context.fill();
    }
    context.strokeStyle = '#cbd5e1';
    context.lineWidth = (structure.kind === 'wall' ? 4 : 1.5) * ratio;
    context.stroke();
    const [lx, ly] = points[0];
    context.fillStyle = '#e2e8f0';
    context.fillText(`${structure.name} · ${structure.height} m`, lx + 4 * ratio, ly - 5 * ratio);
  }
  for (const reflector of state.scene.reflectors) {
    const [x1, y1] = toCanvas(reflector.x1, reflector.y1);
    const [x2, y2] = toCanvas(reflector.x2, reflector.y2);
    context.strokeStyle = '#d6c08f';
    context.lineWidth = 4 * ratio;
    context.beginPath();
    context.moveTo(x1, y1);
    context.lineTo(x2, y2);
    context.stroke();
    context.fillStyle = '#d6c08f';
    context.fillText(reflector.name, (x1 + x2) / 2 + 6 * ratio, (y1 + y2) / 2 - 6 * ratio);
  }
  for (const source of state.scene.noise) {
    const [cx, cy] = toCanvas(source.x, source.y);
    context.strokeStyle = '#f87171';
    context.lineWidth = 1.5 * ratio;
    for (const radius of [5, 9]) {
      context.beginPath();
      context.arc(cx, cy, radius * ratio, 0, 2 * Math.PI);
      context.stroke();
    }
    context.fillStyle = '#fca5a5';
    context.fillText(source.name, cx + 12 * ratio, cy + 4 * ratio);
  }
  state.parties.filter((party) => !party.booth).forEach((party) => {
    const [cx, cy] = toCanvas(party.x, party.y);
    context.fillStyle = '#f472b6';
    context.beginPath();
    context.moveTo(cx, cy - 9 * ratio);
    context.lineTo(cx + 8 * ratio, cy + 6 * ratio);
    context.lineTo(cx - 8 * ratio, cy + 6 * ratio);
    context.closePath();
    context.fill();
    context.fillText(party.name, cx + 11 * ratio, cy + 4 * ratio);
  });

  const [lx, ly] = toCanvas(state.scene.listeningPoint.x, state.scene.listeningPoint.y);
  context.strokeStyle = '#ffffff';
  context.lineWidth = 1 * ratio;
  context.beginPath();
  context.moveTo(lx - 12 * ratio, ly);
  context.lineTo(lx + 12 * ratio, ly);
  context.moveTo(lx, ly - 12 * ratio);
  context.lineTo(lx, ly + 12 * ratio);
  context.stroke();

  for (const device of state.scene.devices) {
    const [cx, cy] = toCanvas(device.x, device.y);
    const size = 7 * ratio;
    context.fillStyle = device.kind === 'phone' ? phoneColor(device) : device.kind === 'pa' ? '#a78bfa' : '#e9e7f2';
    context.beginPath();
    if (device.kind === 'pa') context.rect(cx - size, cy - size, size * 2, size * 2);
    else if (device.kind === 'reference') {
      context.moveTo(cx, cy - size);
      context.lineTo(cx + size, cy);
      context.lineTo(cx, cy + size);
      context.lineTo(cx - size, cy);
      context.closePath();
    } else context.arc(cx, cy, size * 0.85, 0, 2 * Math.PI);
    context.fill();
    if (device.kind !== 'reference') {
      drawAxis(cx, cy, device, device.kind === 'pa' ? '#a78bfa' : '#e2e8f0', device.kind === 'pa' ? 22 : 13, ratio);
    }
    if (device.external) {
      // The external speaker the phone plays through (Bluetooth or a cable), its coverage, and its axis.
      const [bx, by] = toCanvas(device.x + device.external.dx, device.y + device.external.dy);
      context.strokeStyle = '#38bdf8';
      context.lineWidth = 1 * ratio;
      context.setLineDash([2 * ratio, 2 * ratio]);
      context.beginPath();
      context.moveTo(cx, cy);
      context.lineTo(bx, by);
      context.stroke();
      context.setLineDash([]);
      drawCoverage(bx, by, device.external, ratio);
      context.fillStyle = '#38bdf8';
      context.fillRect(bx - 4 * ratio, by - 4 * ratio, 8 * ratio, 8 * ratio);
      drawAxis(bx, by, device.external, '#38bdf8', 13, ratio);
    }
    if (device.locationOff) {
      context.setLineDash([3 * ratio, 3 * ratio]);
      context.strokeStyle = '#f87171';
      context.lineWidth = 1.5 * ratio;
      context.beginPath();
      context.arc(cx, cy, size * 1.6, 0, 2 * Math.PI);
      context.stroke();
      context.setLineDash([]);
    }
    if (device.id === selected) {
      context.strokeStyle = '#ffffff';
      context.lineWidth = 2 * ratio;
      context.beginPath();
      context.arc(cx, cy, size * 1.9, 0, 2 * Math.PI);
      context.stroke();
    }
    context.fillStyle = '#ffffff';
    const role = state.alignment.weighting === 'follow' ? state.alignment.roles[device.id]?.role : undefined;
    // A crowd of phones names only the selected one.
    const crowded = state.scene.devices.length > 30 && device.kind === 'phone' && device.id !== selected;
    if (!crowded) context.fillText(role ? `${device.name} · ${role}` : device.name, cx + 11 * ratio, cy - 8 * ratio);
  }
  listening.drawMarker(context, toCanvas, ratio);
}

/**
 * A loudspeaker's axis: a line in its facing direction, shortened by how far it tilts; a ring when it
 * points up (solid) or down (dashed).
 */
function drawAxis(cx, cy, speaker, color, length, ratio) {
  const tilt = speaker.tiltDeg ?? 0;
  const angle = (speaker.facingDeg * Math.PI) / 180;
  const reach = Math.cos((tilt * Math.PI) / 180) * length * ratio;
  context.strokeStyle = color;
  context.lineWidth = 2 * ratio;
  if (reach > 3 * ratio) {
    context.beginPath();
    context.moveTo(cx, cy);
    context.lineTo(cx + Math.sin(angle) * reach, cy - Math.cos(angle) * reach);
    context.stroke();
  }
  if (Math.abs(tilt) >= 45) {
    context.lineWidth = 1.2 * ratio;
    if (tilt < 0) context.setLineDash([2 * ratio, 2 * ratio]);
    context.beginPath();
    context.arc(cx, cy, 11 * ratio, 0, 2 * Math.PI);
    context.stroke();
    context.setLineDash([]);
  }
}

/**
 * A catalogue speaker's nominal horizontal coverage as a faint wedge around its axis (none when it
 * covers all around or faces up or down, where the wedge would mislead).
 */
function drawCoverage(cx, cy, speaker, ratio) {
  const coverage = speaker.directivity?.coverage;
  if (!coverage || coverage.horizontalDeg >= 360 || Math.abs(speaker.tiltDeg ?? 0) >= 60) return;
  const axis = ((speaker.facingDeg - 90) * Math.PI) / 180;
  const half = ((coverage.horizontalDeg / 2) * Math.PI) / 180;
  context.fillStyle = 'rgba(56, 189, 248, 0.16)';
  context.beginPath();
  context.moveTo(cx, cy);
  context.arc(cx, cy, 34 * ratio, axis - half, axis + half);
  context.closePath();
  context.fill();
}

/** Where a loudspeaker points, in words. */
function orientation(speaker) {
  const tilt = speaker.tiltDeg ?? 0;
  if (tilt >= 80) return 'face up';
  if (tilt <= -80) return 'face down';
  return `faces ${Math.round(speaker.facingDeg)}°${tilt ? `, ${Math.abs(tilt)}° ${tilt > 0 ? 'up' : 'down'}` : ''}`;
}

/** Six bands as filled or empty marks. */
const bandMarks = (bands) => bands.map((on) => (on ? '▮' : '▯')).join('');

// ---- panels --------------------------------------------------------------------------------

const fmt = (value, digits = 1, unit = '') => (value === null || value === undefined ? '—' : `${Number(value).toFixed(digits)}${unit}`);

function grade(value, good, warn) {
  if (value === null || value === undefined) return '';
  const size = Math.abs(value);
  return size <= good ? 'good' : size <= warn ? 'warn' : 'bad';
}

function renderSummary() {
  const report = state.report;
  if (!report) {
    $('summary').replaceChildren(h('div', { class: 'stat' }, h('b', {}, '…'), h('span', {}, 'Waiting for the first calibration')));
    return;
  }
  const ranged = report.pairs.filter((pair) => pair.estimatedM !== null && !pair.rejected);
  const errors = ranged.map((pair) => Math.abs(pair.errorM)).sort((a, b) => a - b);
  const two = ranged.filter((pair) => pair.method === 'two-way').length;
  const planner = state.alignment.planner;
  const aligned = Object.values(state.alignment.devices).filter((device) => device.state === 'accepted').length;
  const points = state.alignment.measuredPoints;
  const worst = points.length ? Math.max(...points.map((point) => point.plannedMs)) : null;
  const signal = report.mode === 'oracle' ? 'Oracle round' : report.mode === 'announce' ? `Announces, ${report.slots} slots` : `Probes, ${report.slots} slots`;
  const stats = [
    [signal, report.probe],
    [`${Math.round(report.detectionRate * 100)} %`, 'Detections'],
    ...(report.announce ? [
      [String(report.announce.misidentified), 'Wrong speaker named'],
      [report.announce.selfCancellationDb === null ? '—' : `${report.announce.selfCancellationDb} dB`, 'Own announce cancelled'],
    ] : []),
    [`${ranged.length}/${report.pairs.length}`, `Pairs ranged (${two} two-way)`],
    [errors.length ? `${(errors[errors.length >> 1] * 100).toFixed(0)} cm` : '—', 'Median range error'],
    [planner ? `v${planner.planVersion}${planner.coherent ? ' ✓' : ''}` : '—', planner ? 'Helper plan (coherent ✓)' : 'Plan (DJ app plans)'],
    [String(aligned), 'Devices playing a plan'],
    ...(state.alignment.weighting === 'follow'
      ? [[String(Object.values(state.alignment.roles).filter((role) => role.following).length), 'Speakers following the flow']] : []),
    [`${state.alignment.graph.observations} / ${state.alignment.graph.members}`, 'Planner input: observations / members'],
    [worst === null ? '—' : `${worst.toFixed(2)} ms`, 'Worst spread where aligned'],
    ...(report.announce?.moving.length ? [[`${report.announce.moving.length}`, 'Detections with a Doppler search']] : []),
    [`${report.temperatureC} / ${report.assumedTemperatureC} °C`, 'Air / assumed temperature'],
    [`${report.computeMs} ms`, 'Simulation time'],
  ];
  $('summary').replaceChildren(...stats.map(([value, label]) => h('div', { class: 'stat' }, h('b', {}, value), h('span', {}, label))));
}

function renderResults() {
  const report = state.report;
  if (!report) return $('results').replaceChildren();
  const head = h('tr', {}, ...['Device', 'Party', 'Plan (§9)', 'Weight', 'Latency err', 'Level est / true', 'GPS → est pos err', 'Bearing err',
    'To floor true / est', 'Delay err', 'Timing err', 'Arrival'].map((label) => h('th', {}, label)));
  const rows = report.devices.map((device) => {
    const phone = state.phones[device.id];
    const party = device.kind === 'phone' ? (phone?.sessionCode ? `${phone.sessionCode} · ${phone.sync.replace('_', ' ')}` : 'not joined') : device.kind;
    const align = device.alignment;
    const plan = state.alignment.devices[device.id];
    const following = state.alignment.roles[device.id]?.following;
    const planText = following ? 'none needed' : !plan ? '—' : plan.state === 'accepted' ? `+${plan.targetDelayMs.toFixed(2)} ms` : plan.state === 'rejected' ? `refused: ${plan.reason}` : (plan.plannerState ?? 'no plan');
    const row = h('tr', { 'data-selected': String(device.id === selected) },
      h('td', {}, device.name),
      h('td', {}, party),
      h('td', { class: plan?.state === 'accepted' ? 'good' : plan?.state === 'rejected' ? 'bad' : '' }, planText),
      h('td', { class: state.alignment.roles[device.id]?.following ? 'good' : '' }, weightText(device.id)),
      h('td', { class: grade(device.latency.errorMs, 0.2, 1) }, fmt(device.latency.errorMs, 2, ' ms')),
      h('td', { class: grade(device.level.errorDb, 2, 5) }, `${fmt(device.level.estimatedDb)} / ${device.level.trueDb} dB`),
      h('td', { class: device.position.estimatedErrorM < device.position.gpsErrorM ? 'good' : '' },
        `${fmt(device.position.gpsErrorM)} → ${fmt(device.position.estimatedErrorM)} m`),
      h('td', { class: grade(device.bearingErrorDeg, 3, 10) }, fmt(device.bearingErrorDeg, 1, '°')),
      h('td', {}, align ? `${fmt(align.trueDistanceM)} / ${fmt(align.estimatedDistanceM)} m` : '—'),
      h('td', { class: align?.calibrated ? grade(align.delayErrorMs, 0.5, 2) : 'bad' }, align ? (align.calibrated ? fmt(align.delayErrorMs, 2, ' ms') : 'silent') : '—'),
      h('td', { class: align?.calibrated ? grade(align.timingErrorMs, 1, 3) : '' }, align?.calibrated ? fmt(align.timingErrorMs, 2, ' ms') : '—'),
      h('td', {}, align?.arrivalMs == null ? '—' : fmt(align.arrivalMs, 2, ' ms')));
    row.addEventListener('click', () => select(device.id));
    return row;
  });
  $('results').replaceChildren(h('thead', {}, head), h('tbody', {}, rows));
}

/** A speaker's role and largest share elsewhere; how a follower follows. */
function weightText(id) {
  const role = state.alignment.roles[id];
  if (!role) return '—';
  if (role.following) return `follows ${role.following.flowFrom}, ${role.following.gainDb.toFixed(1)} dB`;
  return `${role.role} (${Math.round(role.share * 100)} %${role.at ? ` at ${role.at}` : ''})`;
}

function renderPoints() {
  const points = state.alignment.measuredPoints;
  const name = (id) => state.scene.devices.find((device) => device.id === id)?.name ?? id;
  if (!points.length) {
    return $('points').replaceChildren(h('tbody', {}, h('tr', {}, h('td', { class: 'muted' }, 'No microphone hears two planned speakers at comparable levels yet.'))));
  }
  const head = h('tr', {}, ...['Microphone', 'Speakers audible together', state.alignment.weighting === 'follow' ? 'Planned or following' : 'Planned', 'Unaligned'].map((label) => h('th', {}, label)));
  const rows = points.map((point) => h('tr', {},
    h('td', {}, name(point.deviceId)),
    h('td', {}, point.speakers.map(name).join(', ')),
    h('td', { class: grade(point.plannedMs, 1, 3) }, fmt(point.plannedMs, 2, ' ms')),
    h('td', {}, fmt(point.unalignedMs, 1, ' ms'))));
  $('points').replaceChildren(h('thead', {}, head), h('tbody', {}, rows));
}

function renderDelivery() {
  const delivery = state.delivery;
  if (!delivery) {
    $('delivery-summary').replaceChildren();
    $('delivery-cells').replaceChildren();
    return;
  }
  const s = delivery.summary;
  const stats = [
    [`${delivery.mode} · ${delivery.transport}`, 'Delivery · internet transport'],
    [delivery.bitrate === 'adaptive' ? `adaptive${delivery.meshKbps === null ? '' : ` · mesh ${delivery.meshKbps}`}` : 'fixed', 'Bitrate (mesh rung, kbit/s)'],
    [`${s.playing} / ${s.phones}`, 'Phones playing'],
    [String(s.late), 'Late (the PA covers them)'],
    [String(s.undelivered), 'Undelivered (too lossy, no Bluetooth)'],
    [s.nearestPlayingM === null ? '—' : `${s.nearestPlayingM} m`, 'Nearest playing phone'],
    [s.farthestLateM === null ? '—' : `${s.farthestLateM} m`, 'Farthest late phone'],
    [s.maxDelayMs === null ? '—' : `${(s.maxDelayMs / 1000).toFixed(2)} s`, 'Longest delay (budget 3 s)'],
    [`${s.frozenSecondsPerMinute} s/min`, `Frozen per playing phone (${s.phonesFreezing} froze)`],
    [`${Math.round(s.viaBluetooth * 100)} %`, 'Frames first over Bluetooth'],
    [`${s.internetPhones}`, 'Phones on the cells'],
    [`${Math.round(s.peakCellLoad * 100)} %`, 'Busiest cell at its peak'],
  ];
  $('delivery-summary').replaceChildren(...stats.map(([value, label]) => h('div', { class: 'stat' }, h('b', {}, value), h('span', {}, label))));
  const head = h('tr', {}, ...['Cell', 'Phones on it', 'Mean load', 'Peak load', 'Peak queue'].map((label) => h('th', {}, label)));
  $('delivery-cells').replaceChildren(h('thead', {}, head), h('tbody', {}, delivery.cells.map((cell) => h('tr', {},
    h('td', {}, cell.name), h('td', {}, String(cell.subscribers)), h('td', {}, `${Math.round(cell.meanLoad * 100)} %`),
    h('td', { class: cell.peakLoad > 0.95 ? 'bad' : cell.peakLoad > 0.85 ? 'warn' : 'good' }, `${Math.round(cell.peakLoad * 100)} %`),
    h('td', {}, `${cell.peakQueueMs} ms`)))));
}

let comparisonVersion = -1;
async function renderComparison() {
  if (!state.delivery || comparisonVersion === state.version) return;
  comparisonVersion = state.version;
  const outcomes = await api('/api/delivery/compare');
  const head = h('tr', {}, ...['Delivery', 'Transport', 'Playing', 'Late', 'Nearest playing', 'Frozen', 'Phones freezing', 'Via Bluetooth', 'On cells', 'Peak cell']
    .map((label) => h('th', {}, label)));
  const current = (outcome) => outcome.mode === state.settings.delivery && (outcome.mode === 'ideal' || outcome.transport === state.settings.transport);
  const rows = outcomes.map((outcome) => h('tr', { 'data-selected': String(current(outcome)) },
    h('td', {}, outcome.mode), h('td', {}, outcome.mode === 'ideal' ? '—' : outcome.transport),
    h('td', {}, `${outcome.playing} / ${outcome.phones}`), h('td', {}, String(outcome.late)),
    h('td', {}, outcome.nearestPlayingM === null ? '—' : `${outcome.nearestPlayingM} m`),
    h('td', { class: grade(outcome.frozenSecondsPerMinute, 0.5, 3) }, `${outcome.frozenSecondsPerMinute} s/min`),
    h('td', {}, String(outcome.phonesFreezing)), h('td', {}, `${Math.round(outcome.viaBluetooth * 100)} %`),
    h('td', {}, String(outcome.internetPhones)), h('td', {}, `${Math.round(outcome.peakCellLoad * 100)} %`)));
  $('delivery-compare').replaceChildren(h('caption', { class: 'muted' }, 'Every mode, planned in process with the same round (a what-if; the party runs the selected row)'),
    h('thead', {}, head), h('tbody', {}, rows));
}

function renderPairs() {
  const report = state.report;
  // The oracle ranges no pairs, and a hundred devices make no readable matrix.
  if (!report || report.pairs.length === 0) return $('pairs').replaceChildren(h('p', { class: 'muted' }, 'No pairwise ranging in this round.'));
  const ids = report.deviceIds;
  const lookup = new Map(report.pairs.map((pair) => [`${pair.a}|${pair.b}`, pair]));
  const cells = [h('span', { class: 'head' }, ''), ...ids.map((id) => h('span', { class: 'head' }, id))];
  for (const a of ids) {
    cells.push(h('span', { class: 'head' }, a));
    for (const b of ids) {
      const pair = lookup.get(`${a}|${b}`) ?? lookup.get(`${b}|${a}`);
      if (!pair) {
        cells.push(h('span', {}, a === b ? '·' : ''));
        continue;
      }
      const method = pair.rejected ? 'rejected' : pair.method ?? 'none';
      const text = pair.rejected ? '×' : pair.errorM === null ? '' : `${Math.round(pair.errorM * 100)}`;
      cells.push(h('span', {
        'data-method': method,
        title: `${pair.a}–${pair.b}: ${method}, true ${pair.trueM} m, estimated ${pair.estimatedM ?? '—'} m, margin ${pair.snrDb ?? '—'} dB`,
      }, text));
    }
  }
  $('pairs').style.gridTemplateColumns = `repeat(${ids.length + 1}, 30px)`;
  $('pairs').replaceChildren(...cells);
}

function renderDevicePanel() {
  const device = state.scene.devices.find((entry) => entry.id === selected);
  if (!device) return;
  const phone = state.phones[device.id];
  const result = state.report?.devices.find((entry) => entry.id === device.id);
  const items = [
    ['Kind', device.kind],
    ['Position', `${device.x.toFixed(0)}, ${device.y.toFixed(0)} m`],
    ['Ground altitude', `${device.ground.toFixed(1)} m`],
    ['Probe level', `${device.probeLevelDb} dB @ 1 m`],
    ['Output latency', `${(device.outputLatencyS * 1000).toFixed(0)} ms`],
    ['Clock-sync residual', `${(device.syncErrorS * 1000).toFixed(2)} ms`],
  ];
  const delivered = state.delivery?.devices[device.id];
  if (delivered) {
    items.push(
      ['Delivery (§10)', `${delivered.route}${delivered.cellId ? ` via ${delivered.cellId} (signal ${delivered.signal})` : ''}, ${delivered.bluetoothNeighbours} Bluetooth links${delivered.hopsFromHost === null ? '' : `, ${delivered.hopsFromHost} hops from the DJ laptop`}`],
      ['Earliest delay', delivered.minDelayS === null ? `none (loses ${Math.round(delivered.lossFraction * 100)} %)` : `${(delivered.minDelayS * 1000).toFixed(0)} ms (bound ${(delivered.boundS * 1000).toFixed(0)} ms)`],
      ['Stream', `${delivered.kbps} kbit/s most of the time (mean ${delivered.meanKbps}), ${delivered.rungSwitchesPerMinute} rung changes a minute`],
      ['PA wavefront here', delivered.wavefrontMs === null ? '—' : `${delivered.wavefrontMs.toFixed(1)} ms, ${delivered.distanceM} m from the PA`],
      ['Plays at', delivered.plannedMs === null ? `silent (${delivered.state ?? 'no plan'})` : `${delivered.plannedMs.toFixed(1)} ms (${delivered.state}), ${delivered.freezes} freezes, ${(delivered.frozenFraction * 60).toFixed(2)} s/min frozen`],
    );
  }
  if (phone) items.push(['Party', phone.sessionCode ? `${phone.sessionCode} (${phone.sync.replace('_', ' ')})` : 'not joined'], ['Screen open', phone.ui ? 'yes' : 'no']);
  if (result?.alignment?.calibrated) items.push(['§3 estimate', `+${result.alignment.delayMs.toFixed(2)} ms, ${result.alignment.gainDb.toFixed(1)} dB`]);
  const plan = state.alignment.devices[device.id];
  if (plan) {
    items.push(['§9 plan', plan.state === 'accepted' ? `v${plan.planVersion}: +${plan.targetDelayMs.toFixed(2)} ms (now ${plan.delayMs.toFixed(2)})` : plan.state === 'rejected' ? `refused v${plan.planVersion}: ${plan.reason}` : `none (${plan.plannerState ?? 'waiting'})`]);
    // Band gains (equalization, P2P §56.4): 0 neutral, − not reproduced or muted.
    if (plan.state === 'accepted' && plan.bandGainsDb) {
      items.push(['Band gains', plan.bandGainsDb.map((gain) => (gain === null ? '−' : gain === 0 ? '0' : gain.toFixed(1))).join(' / ') + ' dB']);
    }
  }
  const color = state.report?.announce?.colors[device.id];
  if (color) items.push(['Announce', `slot ${color.slot + 1}, code ${color.code}, +${(color.offsetS * 1000).toFixed(0)} ms`]);
  items.push(['Loudspeaker', `${device.speaker.lowCutHz} Hz – ${(device.speaker.highCutHz / 1000).toFixed(1)} kHz, drive ${device.speaker.drive}, ${orientation(device)}`]);
  if (device.external) {
    const route = device.external;
    const coverage = route.directivity?.coverage;
    items.push(['Plays through', `${route.name} (${route.kind}): ${route.programLevelDb} dB at 1 m, ${route.speaker.lowCutHz} Hz – ${(route.speaker.highCutHz / 1000).toFixed(1)} kHz, `
      + `${route.codecCutHz ? `codec cut ${(route.codecCutHz / 1000).toFixed(1)} kHz` : 'no codec'}, +${(route.latencyS * 1000).toFixed(0)} ms, `
      + `${coverage ? `covers ${coverage.horizontalDeg}° × ${coverage.verticalDeg}°, ` : ''}${orientation(route)}`]);
  }
  const check = state.soundings?.devices.find((entry) => entry.deviceId === device.id);
  if (check) {
    items.push(
      ['Output check latency', `${fmt(check.latency.estimatedMs, 2)} / ${check.latency.trueMs.toFixed(2)} ms (est / true)`],
      ['Bands (40 Hz → 16 kHz)', `${bandMarks(check.supportedBands.estimated)} measured · ${bandMarks(check.supportedBands.true)} true`],
      ['Axis from neighbours', check.axis
        ? `${orientation({ facingDeg: check.axis.azimuthDeg, tiltDeg: check.axis.elevationDeg })} · alternatives up to ${check.axis.ambiguityDeg}° away · ${check.axis.fitErrorDb} dB RMS fit error (${check.axis.neighbours} neighbours)`
        : 'No directional fit from the measured bands'],
    );
  }
  const role = state.alignment.roles[device.id];
  if (role) items.push(['Weight (P2P §51)', weightText(device.id)]);
  const children = [
    h('h2', {}, device.name),
    h('dl', {}, items.flatMap(([term, value]) => [h('dt', {}, term), h('dd', {}, value)])),
  ];
  if (device.kind === 'phone') {
    const location = h('input', { type: 'checkbox', checked: Boolean(device.locationOff) });
    location.addEventListener('change', () => void api('/api/device', { id: device.id, locationOff: location.checked }).then(refresh));
    children.push(h('label', { class: 'check' }, location, ' Location permission off'));
  }
  $('device-info').replaceChildren(...children);
  // The phone screen lives in its own slot and is rebuilt only when the selection changes:
  // re-inserting an iframe would reload it.
  const phoneId = device.kind === 'phone' ? device.id : '';
  if (phoneId !== shownPhone) {
    shownPhone = phoneId;
    $('phone-slot').replaceChildren(...(phoneId ? [
      h('h2', {}, 'Phone screen (the real mobile UI)'),
      h('div', { class: 'phone-frame' }, h('iframe', { src: `/phone/?device=${encodeURIComponent(phoneId)}`, title: `${device.name} phone screen` })),
    ] : []));
  }
}

function renderParties() {
  $('parties').replaceChildren(...state.parties.map((party) => h('li', {},
    h('strong', {}, party.name),
    h('span', {}, h('code', {}, party.sessionCode), ` · ${party.source === 'dj-app' ? 'DJ app' : 'simulated'}${party.booth ? ' · at the booth PA' : ''}`),
    h('span', { class: 'muted' }, `${party.speakerCount} speakers${party.phoneIds.length ? `: ${party.phoneIds.join(', ')}` : ''}`))));
}

function buildSettings() {
  const scene = state.scene;
  const send = (changes) => void api('/api/settings', changes).then(refresh).catch((error) => { $('status').textContent = error.message; });
  const select = (key, options, value) => {
    const element = h('select', { name: key }, Object.entries(options).map(([option, label]) => h('option', { value: option, selected: option === value }, label)));
    element.addEventListener('change', () => send({ [key]: element.value }));
    return element;
  };
  const number = (key, value, min, max, step = 1) => {
    const element = h('input', { type: 'number', name: key, value, min, max, step });
    element.addEventListener('change', () => send({ [key]: Number(element.value) }));
    return element;
  };
  const check = (key, value) => {
    const element = h('input', { type: 'checkbox', name: key, checked: value });
    element.addEventListener('change', () => send({ [key]: element.checked }));
    return element;
  };
  $('settings').replaceChildren(
    h('label', {}, 'Speaker weights', select('weighting', { every: 'Plan every speaker (§9)', follow: 'Plan leaders; others follow the flow (P2P §51)' }, state.settings.weighting)),
    h('label', { class: 'check' }, check('outputCheck', state.settings.outputCheck), 'Output check per band when a device joins'),
    h('label', {}, 'Program delivery (§10)', select('delivery', { ideal: 'Ideal (instant)', internet: 'Internet only', hybrid: 'Internet + Bluetooth repair', offload: 'Bluetooth offload (feeders)' }, state.settings.delivery)),
    h('label', {}, 'Internet transport', select('transport', { tcp: 'TCP (WebSocket fan-out)', datagram: 'Datagrams (QUIC/WebRTC-style)' }, state.settings.transport)),
    h('label', {}, 'Bitrate', select('bitrate', { fixed: 'One stream (the network\'s bitrate)', adaptive: 'Adaptive ladder 128–32 kbit/s (§10.6)' }, state.settings.bitrate)),
    h('label', {}, 'Calibration signal', select('calibrationMode', { announce: 'Coded announces (shared slots)', probe: 'One probe per slot', oracle: 'Oracle (large venues)' }, scene.calibrationMode)),
    h('label', { class: 'check' }, check('dopplerSearch', scene.dopplerSearch), 'Doppler search for moving devices'),
    h('label', {}, 'Announce slots', number('announceSlots', scene.announceSlots, 1, 6)),
    h('label', {}, 'Clock-sync residual × scene', number('clockSyncScale', scene.clockSyncScale, 0.05, 2, 0.05)),
    h('label', {}, 'PA look-ahead s (0 = today\'s DJ app)', number('paLookaheadS', scene.paLookaheadS, 0, 2, 0.1)),
    h('label', {}, 'Probe band (probe mode)', select('probe', scene.probes, scene.probe)),
    h('label', {}, 'Detector', select('detector', { matched: 'Matched filter (CFAR)', phat: 'GCC-PHAT' }, scene.detector)),
    h('label', {}, 'Air temperature °C', number('temperatureC', scene.air.temperatureC, -20, 45)),
    h('label', {}, 'Temperature devices assume °C', number('assumedTemperatureC', scene.assumedTemperatureC, -20, 45)),
    h('label', {}, 'Humidity %', number('humidityPercent', scene.air.humidityPercent, 5, 100, 5)),
    h('label', {}, 'Music cancellation dB', number('programCancellationDb', scene.programCancellationDb, 0, 40)),
    h('label', { class: 'check' }, check('musicDuringCalibration', scene.musicDuringCalibration), 'Music plays during calibration'),
    h('label', { class: 'check' }, check('autoPlayers', state.settings.autoPlayers), 'Phones without an open screen auto-join'),
  );
  settingsBuilt = true;
}

function select(id) {
  selected = id;
  render();
}

function render() {
  $('helper-url').textContent = state.helperUrl;
  $('status').textContent = state.calibrating ? 'Calibrating…' : state.report ? `Calibrated ${state.report.deviceIds.length} devices` : 'Starting…';
  $('status').dataset.busy = String(state.calibrating);
  $('legend').textContent = OVERLAYS[$('overlay').value].legend;
  if (!settingsBuilt) buildSettings();
  renderSummary();
  renderResults();
  renderPoints();
  renderDelivery();
  renderComparison().catch(() => { comparisonVersion = -1; });
  renderPairs();
  renderDevicePanel();
  renderParties();
  draw();
}

async function refresh() {
  try {
    state = await api('/api/state');
    if (!selected) selected = state.scene.devices.find((device) => device.kind === 'phone')?.id ?? '';
    if (!terrainImage) {
      terrainImage = buildTerrainImage(await api('/api/terrain'));
      resizeCanvas();
    }
    const mode = $('playback').value;
    const key = `${state.version}|${mode}`;
    if (key !== fieldKey) {
      field = await api(`/api/field?mode=${mode}`);
      fieldKey = key;
      fieldImage = buildFieldImage();
    }
    if (!drag) render();
    listening.update();
  } catch (error) {
    $('status').textContent = `Simulator unreachable: ${error.message}`;
  }
}

// ---- interaction ---------------------------------------------------------------------------

function deviceAt(event) {
  const rect = canvas.getBoundingClientRect();
  const ratio = canvas.width / rect.width;
  const cx = (event.clientX - rect.left) * ratio;
  const cy = (event.clientY - rect.top) * ratio;
  const { toCanvas } = view();
  let best = null;
  let bestDistance = 14 * (window.devicePixelRatio || 1);
  for (const device of state.scene.devices) {
    const [x, y] = toCanvas(device.x, device.y);
    const distance = Math.hypot(x - cx, y - cy);
    if (distance < bestDistance) {
      best = device;
      bestDistance = distance;
    }
  }
  return { device: best, cx, cy };
}

canvas.addEventListener('pointerdown', (event) => {
  if (!state) return;
  const { device, cx, cy } = deviceAt(event);
  if (!device) {
    // Empty ground: the listening panel's listener stands here.
    const [x, y] = view().toWorld(cx, cy);
    listening.place(x, y);
    return;
  }
  select(device.id);
  drag = { device, moved: false };
  canvas.dataset.drag = 'true';
  canvas.setPointerCapture(event.pointerId);
});

canvas.addEventListener('pointermove', (event) => {
  if (!drag) return;
  const { cx, cy } = deviceAt(event);
  const [x, y] = view().toWorld(cx, cy);
  drag.device.x = x;
  drag.device.y = y;
  drag.moved = true;
  draw();
});

canvas.addEventListener('pointerup', () => {
  if (!drag) return;
  const { device, moved } = drag;
  drag = null;
  canvas.dataset.drag = 'false';
  if (moved) void api('/api/device', { id: device.id, x: device.x, y: device.y }).then(refresh);
});

for (const id of ['overlay', 'playback']) {
  $(id).addEventListener('change', () => {
    fieldKey = '';
    void refresh();
  });
}
for (const id of ['arrows', 'reach', 'mesh']) $(id).addEventListener('change', draw);
$('overlay').addEventListener('change', () => {
  fieldImage = buildFieldImage();
});
$('calibrate').addEventListener('click', () => {
  $('status').textContent = 'Calibrating…';
  void api('/api/calibrate', {}).then(refresh);
});
$('copy-helper').addEventListener('click', () => void navigator.clipboard?.writeText(state?.helperUrl ?? ''));
window.addEventListener('resize', resizeCanvas);

void refresh();
setInterval(() => void refresh(), 1_000);

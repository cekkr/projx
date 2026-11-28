// Reference maps for docs/graph: the seeded scenes calibrated and planned in process exactly as
// RESULTS.md does, drawn as PNG maps (sync spread, echo risk, level, tone, the calibration round, the
// festival's delivery states) and animated GIFs (sound fronts with and without §9, the festival's
// wavefront, the garden's guests joining one by one). Pure: the same code and scenes give the same
// bytes; src/results/maps-main.ts writes them.

import type { Dsp } from 'projx-dsp';
import type { PlannerOptions } from 'projx-node-helper/spatial';
import { ORACLE_BAND_HZ, oracleCalibration } from '../calibration/oracle.ts';
import { coarseLocation, runCalibration, type CalibrationReport } from '../calibration/run.ts';
import { runSoundings } from '../calibration/sounding.ts';
import { planInProcess, type InProcessPlan } from '../transport/compare.ts';
import { capabilitiesOf } from '../party/alignment.ts';
import { arrivalsAt, metricsFor, playbackGainDb, PROGRAM_FREQUENCY_HZ, toneAt, type Playback } from '../world/field.ts';
import { festivalScene } from '../world/festival.ts';
import { gardenScene } from '../world/garden.ts';
import { devicePosition, directivityDb, isPrimary, sourceOf, speakerResponseDb, type Path } from '../world/propagation.ts';
import { airAbsorptionDbPerMeter } from '../world/atmosphere.ts';
import { DEFAULT_CLOCK_SYNC_SCALE, LISTENER_HEIGHT_M, hillScene, scaleClockSync, sumDb, type Device, type Scene } from '../world/scene.ts';
import { PLAIN_PHONES, PLAIN_RANGE_M } from '../world/plain.ts';
import { PLAIN_PLANNERS, plainRound } from './plain.ts';
import { heightAt, onGround } from '../world/terrain.ts';
import { encodeGif, encodePng, Raster, textWidth, type Rgb } from './image.ts';
import { LISTEN_CHUNKS, CHUNK, type ListenCapture } from '../calibration/capture.ts';
import { COUNTRYSIDE_RANGE_M, COUNTRYSIDE_SPEAKERS } from '../world/countryside.ts';
import { COUNTRYSIDE_PLANNERS, countrysideRound, FAR_M, localNow, PARTY_GROUND_M, planCountryside, quantile, type CountrysidePlan, type CountrysideRound, type Program } from './countryside.ts';
import { plannedPlayback } from './report.ts';

export const MAPS_COMMAND = 'npm run maps -w projx-simulator';
/** Seconds of program each microphone correlates to hear a plan. */
const LISTEN_CHUNKS_S = ((LISTEN_CHUNKS * CHUNK) / 48_000).toFixed(1);

export interface MapImage {
  /** File name in docs/graph. */
  file: string;
  title: string;
  /** What the image shows, for docs/graph/README.md. */
  caption: string;
  bytes: Uint8Array;
}

// ---- colours -----------------------------------------------------------------------------------

const GREEN: Rgb = [74, 222, 128];
const YELLOW: Rgb = [251, 191, 36];
const RED: Rgb = [248, 113, 113];
const BLUE: Rgb = [96, 165, 250];
const SLATE: Rgb = [148, 163, 184];
const CYAN: Rgb = [34, 211, 238];
const ORANGE: Rgb = [251, 146, 60];
const AMBER: Rgb = [255, 196, 87];
const WHITE: Rgb = [241, 240, 245];
const MUTED: Rgb = [151, 148, 166];
const INK: Rgb = [16, 15, 22];
const PANEL: Rgb = [24, 23, 32];

type Stops = ReadonlyArray<readonly [number, Rgb]>;

function ramp(stops: Stops, value: number): Rgb {
  if (value <= stops[0]![0]) return stops[0]![1];
  for (let i = 1; i < stops.length; i++) {
    const [v1, c1] = stops[i]!;
    if (value <= v1) {
      const [v0, c0] = stops[i - 1]!;
      const t = (value - v0) / (v1 - v0);
      return [0, 1, 2].map((c) => Math.round(c0[c]! + (c1[c]! - c0[c]!) * t)) as unknown as Rgb;
    }
  }
  return stops.at(-1)![1];
}

/** The dashboard's overlays (web/dashboard.js), with the same stops. */
const SPREAD: Stops = [[0, GREEN], [2, YELLOW], [10, RED]];
const ECHO: Stops = [[-20, YELLOW], [0, RED]];
/** A copy more than 20 ms before the loudest arrival, against it (a pre-echo, P2P §59). */
const MAGENTA: Rgb = [232, 121, 249];
const PRE_ECHO: Stops = [[-20, [129, 140, 248]], [0, MAGENTA]];
const LEVEL: Stops = [[50, BLUE], [80, GREEN], [100, YELLOW], [115, RED]];
const TONE: Stops = [[-30, BLUE], [-12, SLATE], [0, GREEN], [12, YELLOW]];
/** Level a set of speakers adds over the PA alone, dB. */
const ADDED: Stops = [[0, BLUE], [3, GREEN], [6, YELLOW], [12, RED]];

/** Colours of planner states (the dashboard's delivery colours, plus aligned and excluded). */
const VIOLET: Rgb = [167, 139, 250];
const STATE_COLORS: Record<string, Rgb> = {
  aligned: GREEN, wavefront: CYAN, relay: VIOLET, late: ORANGE, infeasible: RED, excluded: [190, 90, 120], incoherent: [190, 90, 120],
  unmeasured: MUTED, waiting: MUTED, rejected: RED,
};

// ---- sound fronts --------------------------------------------------------------------------------

/**
 * A front fades as its level (dB SPL at 1 kHz, after its planned band gain) falls towards FRONT_FLOOR_DB,
 * where it disappears: it reaches only as far as its power, its owner's volume and its plan carry it (a
 * phone's about 20 m, a boombox's about 100 m, a PA top's several hundred), the louder the farther.
 */
const FRONT_FLOOR_DB = 60;
/** Peak opacity of a front, and how fast its glow fades behind it, seconds (longer on a coarse grid: a front at least a cell wide). */
const FRONT_ALPHA = 0.6;
const FRONT_TRAIL_S = 0.02;

/**
 * How visible a front arriving at `levelDb` is where the loudest arrival is `loudestDb`: the share of its
 * reach still ahead of it, 1 − 10^((floor − level)/20) (half at 6 dB over the floor), times its amplitude
 * against the loudest at half strength (a masked front dims; none 20 dB under the loudest is drawn).
 */
function frontWeight(levelDb: number, loudestDb: number): number {
  if (!(levelDb >= loudestDb - 20) || !(levelDb > FRONT_FLOOR_DB)) return 0;
  return (1 - 10 ** ((FRONT_FLOOR_DB - levelDb) / 20)) * 10 ** ((levelDb - loudestDb) / 40);
}

/** Directions a speaker's front is measured in around its loudspeaker: 5° apart, clockwise from north. */
export const FRONT_DIRECTIONS = 72;

/**
 * How far a playing device's front carries in each direction (FRONT_DIRECTIONS of them), metres: where
 * its level at a listener's height, all six §9 bands together under its plan (each at its centre, after
 * its loudspeaker's response and its plan's band gain, its pattern towards that direction, spreading and
 * air absorption), falls to FRONT_FLOOR_DB. So a horn carries far along its axis and little behind, a
 * boombox turned back at the stage carries back, and a phone lying face up a little all around. Free
 * field: the terrain and structures shape only the fronts drawn per cell (the PA's and the echoes).
 */
export function frontReach(scene: Scene, device: Device, play: Playback): Float64Array {
  const source = sourceOf(device);
  const from = devicePosition(scene, source);
  const bands = ORACLE_BAND_HZ.flatMap((hz) => {
    const gain = playbackGainDb(play, hz);
    return gain === null ? [] : [{ hz, levelDb: source.programLevelDb + speakerResponseDb(source, hz) + gain, alpha: airAbsorptionDbPerMeter(hz, scene.air.temperatureC, scene.air.humidityPercent) }];
  });
  const reach = new Float64Array(FRONT_DIRECTIONS);
  for (let k = 0; k < FRONT_DIRECTIONS; k++) {
    const azimuth = (2 * Math.PI * k) / FRONT_DIRECTIONS;
    // A listener 20 m away that way, at a listener's height over the ground under the loudspeaker.
    const toward = { x: from.x + 20 * Math.sin(azimuth), y: from.y + 20 * Math.cos(azimuth), z: from.z - source.above + LISTENER_HEIGHT_M };
    const levels = bands.map((band) => ({ ...band, levelDb: band.levelDb + directivityDb(source, from, toward, band.hz) }));
    const at = (r: number) => sumDb(levels.map((band) => band.levelDb - 20 * Math.log10(r) - band.alpha * r));
    if (!(at(1) > FRONT_FLOOR_DB)) continue;
    let hi = 2;
    while (at(hi) > FRONT_FLOOR_DB && hi < 100_000) hi *= 2;
    let lo = hi / 2;
    for (let i = 0; i < 30; i++) {
      const mid = Math.sqrt(lo * hi);
      if (at(mid) > FRONT_FLOOR_DB) lo = mid;
      else hi = mid;
    }
    reach[k] = lo;
  }
  return reach;
}

/** Every playing speaker's front reach per direction (`frontReach`), the PA's excepted. */
function frontReaches(scene: Scene, playback: ReadonlyMap<string, Playback>): Map<string, Float64Array> {
  return new Map(scene.devices.flatMap((device) => {
    const play = playback.get(device.id);
    return device.kind === 'phone' && play ? [[device.id, frontReach(scene, device, play)] as const] : [];
  }));
}

/**
 * A speaker's front `travelledM` from its loudspeaker at (x, y) on the map: a ring growing at the speed of
 * sound that fades out at its reach in each direction (`frontReach`), drawn `extraPx` wider.
 */
function frontRing(v: View, raster: Raster, x: number, y: number, travelledM: number, reach: Float64Array, extraPx = 0): void {
  if (!(travelledM >= 0) || !reach.some((carry) => travelledM < carry)) return;
  raster.ring(x, y, Math.max(1.5, travelledM / v.metresPerPixel + extraPx), CYAN, (angle) => {
    // The ring's screen angle (0 east, π/2 south) as an azimuth clockwise from north.
    const azimuth = Math.atan2(Math.cos(angle), -Math.sin(angle));
    const k = ((Math.round((azimuth / (2 * Math.PI)) * FRONT_DIRECTIONS) % FRONT_DIRECTIONS) + FRONT_DIRECTIONS) % FRONT_DIRECTIONS;
    const carry = reach[k]!;
    return travelledM < carry ? FRONT_ALPHA * (1 - travelledM / carry) : 0;
  }, 1);
}

/**
 * Every playing speaker's front (not the PA's) as a ring around its loudspeaker growing at the speed of
 * sound from when it plays, fading out at its reach in each direction: crisp at any map scale, as far
 * as its power, its owner's volume, its plan and its aim carry it.
 */
function speakerRings(v: View, raster: Raster, playback: ReadonlyMap<string, Playback>, reaches: ReadonlyMap<string, Float64Array>, t: number): void {
  for (const [id, play] of playback) {
    const reach = reaches.get(id);
    if (!reach) continue;
    const source = sourceOf(v.scene.devices.find((entry) => entry.id === id)!);
    frontRing(v, raster, v.toX(source.x), v.toY(source.y), (t - play.delayS - play.timingErrorS) * 343, reach);
  }
}

/**
 * Blends the glow of the fronts that have passed a pixel by `t`: each its colour times its weight, fading
 * behind it over `trailS` (at least FRONT_TRAIL_S; a coarse grid needs a front as wide as a cell).
 */
function glow(raster: Raster, i: number, j: number, entries: ReadonlyArray<{ timeS: number; weight: number; color: Rgb }>, t: number, trailS = FRONT_TRAIL_S): void {
  const sum = [0, 0, 0];
  for (const entry of entries) {
    const since = t - entry.timeS;
    if (!(since >= 0) || entry.weight <= 0) continue;
    const weight = entry.weight * Math.exp(-since / trailS);
    for (let c = 0; c < 3; c++) sum[c]! += entry.color[c]! * weight;
  }
  const strength = Math.min(1, Math.max(sum[0]!, sum[1]!, sum[2]!) / 255);
  if (strength > 0.02) raster.blend(i, j, sum.map((value) => Math.min(255, value / Math.max(strength, 1e-9))) as unknown as Rgb, FRONT_ALPHA * strength);
}

// ---- scenes, calibrated and planned --------------------------------------------------------------

interface Planned {
  scene: Scene;
  report: CalibrationReport;
  plan: InProcessPlan;
  playback: Map<string, Playback>;
  states: Map<string, string>;
}

function rendered(scene: Scene, dsp: Dsp): Planned {
  const { gps, altitude } = coarseLocation(scene, scene.devices);
  const coarse = new Map(scene.devices.map((device, index) => [device.id, { ...gps[index]!, z: altitude[index]! }]));
  const report = runCalibration(scene, dsp, { soundings: runSoundings(scene, dsp, { coarse }) });
  return planned(scene, report, 'ideal', 'tcp');
}

function planned(scene: Scene, report: CalibrationReport, mode: Scene['network']['mode'], transport: Scene['network']['transport'], plannerOptions: Partial<PlannerOptions> = {}): Planned {
  const phones = scene.devices.filter((device) => device.kind === 'phone').map((device) => device.id);
  const plan = planInProcess(scene, report, phones, mode, transport, plannerOptions);
  return {
    scene, report, plan, playback: plannedPlayback(scene, report, plan.delays, plan.gains),
    states: new Map(plan.status.speakers.map((speaker) => [speaker.peerId, speaker.state])),
  };
}

const onlyPa = (scene: Scene, playback: ReadonlyMap<string, Playback>) =>
  new Map([...playback].filter(([id]) => scene.devices.find((device) => device.id === id)?.kind === 'pa'));

// ---- fields on a grid ----------------------------------------------------------------------------

interface Grid {
  nx: number;
  ny: number;
  values: Float64Array;
}

type Metric = 'spreadMs' | 'echoDb' | 'preEchoDb' | 'levelDb' | 'toneDb';

/** Where no late copy arrives: far under the echo overlay's −20 dB, so its edges interpolate. */
const NO_ECHO_DB = -60;

/** A metric on an nx × ny grid of listener positions (cell centres, row 0 at the south edge). */
function grid(scene: Scene, playback: ReadonlyMap<string, Playback>, metric: Metric, nx: number, ny: number): Grid {
  const { bounds } = scene.terrain;
  const values = new Float64Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const x = bounds.minX + ((i + 0.5) / nx) * (bounds.maxX - bounds.minX);
      const y = bounds.minY + ((j + 0.5) / ny) * (bounds.maxY - bounds.minY);
      const point = onGround(scene.terrain, x, y, LISTENER_HEIGHT_M);
      let value: number;
      if (metric === 'toneDb') value = toneAt(scene, playback, point);
      else {
        const arrivals = arrivalsAt(scene, playback, point);
        value = arrivals.length ? metricsFor(arrivals)[metric] : NaN;
      }
      values[j * nx + i] = Number.isFinite(value) ? value : (metric === 'echoDb' || metric === 'preEchoDb') && !Number.isNaN(value) ? NO_ECHO_DB : NaN;
    }
  }
  return { nx, ny, values };
}

/** Bilinear value at scene coordinates. */
function sample(scene: Scene, field: Grid, x: number, y: number): number {
  const { bounds } = scene.terrain;
  const u = ((x - bounds.minX) / (bounds.maxX - bounds.minX)) * field.nx - 0.5;
  const v = ((y - bounds.minY) / (bounds.maxY - bounds.minY)) * field.ny - 0.5;
  const i0 = Math.max(0, Math.min(field.nx - 1, Math.floor(u)));
  const j0 = Math.max(0, Math.min(field.ny - 1, Math.floor(v)));
  const i1 = Math.min(field.nx - 1, i0 + 1);
  const j1 = Math.min(field.ny - 1, j0 + 1);
  const fu = Math.max(0, Math.min(1, u - i0));
  const fv = Math.max(0, Math.min(1, v - j0));
  const at = (i: number, j: number) => field.values[j * field.nx + i]!;
  const corners = [[at(i0, j0), (1 - fu) * (1 - fv)], [at(i1, j0), fu * (1 - fv)], [at(i0, j1), (1 - fu) * fv], [at(i1, j1), fu * fv]] as const;
  let sum = 0;
  let weight = 0;
  for (const [value, w] of corners) {
    if (Number.isNaN(value)) continue;
    sum += value * w;
    weight += w;
  }
  return weight > 0 ? sum / weight : NaN;
}

// ---- drawing a venue -----------------------------------------------------------------------------

interface View {
  scene: Scene;
  width: number;
  height: number;
  toX(x: number): number;
  toY(y: number): number;
  metresPerPixel: number;
}

function view(scene: Scene, width: number): View {
  const { bounds } = scene.terrain;
  const spanX = bounds.maxX - bounds.minX;
  const spanY = bounds.maxY - bounds.minY;
  const height = Math.round((width * spanY) / spanX);
  return {
    scene, width, height, metresPerPixel: spanX / width,
    toX: (x) => ((x - bounds.minX) / spanX) * width,
    toY: (y) => ((bounds.maxY - y) / spanY) * height,
  };
}

/** Terrain as a hillshade with a darker line at every metre (as the dashboard draws it). */
function terrain(v: View): Raster {
  const { scene, width, height } = v;
  const { bounds } = scene.terrain;
  const raster = new Raster(width, height);
  const heights = new Float64Array((width + 2) * (height + 2));
  const at = (i: number, j: number) => heights[(j + 1) * (width + 2) + (i + 1)]!;
  for (let j = -1; j <= height; j++) {
    for (let i = -1; i <= width; i++) {
      const x = bounds.minX + ((i + 0.5) / width) * (bounds.maxX - bounds.minX);
      const y = bounds.maxY - ((j + 0.5) / height) * (bounds.maxY - bounds.minY);
      heights[(j + 1) * (width + 2) + (i + 1)] = heightAt(scene.terrain, x, y);
    }
  }
  let min = Infinity;
  let max = -Infinity;
  for (const value of heights) {
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  const step = v.metresPerPixel;
  for (let j = 0; j < height; j++) {
    for (let i = 0; i < width; i++) {
      const z = at(i, j);
      const shade = 0.85 + (0.9 / step) * ((at(i - 1, j) - at(i + 1, j)) + (at(i, j - 1) - at(i, j + 1))) * 0.5;
      const contour = max - min >= 1 && (Math.floor(z) !== Math.floor(at(i + 1, j)) || Math.floor(z) !== Math.floor(at(i, j + 1)));
      const t = (z - min) / (max - min || 1);
      const base = [22 + (112 - 22) * t, 48 + (98 - 48) * t, 34 + (64 - 34) * t];
      const k = Math.max(0.5, Math.min(1.4, shade)) * (contour ? 0.7 : 1);
      raster.data.set([Math.round(base[0]! * k), Math.round(base[1]! * k), Math.round(base[2]! * k), 255], (j * width + i) * 4);
    }
  }
  return raster;
}

function overlay(v: View, raster: Raster, field: Grid, color: (value: number) => [Rgb, number] | null): void {
  const { bounds } = v.scene.terrain;
  for (let j = 0; j < v.height; j++) {
    for (let i = 0; i < v.width; i++) {
      const x = bounds.minX + ((i + 0.5) / v.width) * (bounds.maxX - bounds.minX);
      const y = bounds.maxY - ((j + 0.5) / v.height) * (bounds.maxY - bounds.minY);
      const value = sample(v.scene, field, x, y);
      if (Number.isNaN(value)) continue;
      const painted = color(value);
      if (painted) raster.blend(i, j, painted[0], painted[1]);
    }
  }
}

function structures(v: View, raster: Raster): void {
  for (const structure of v.scene.structures) {
    const points = structure.footprint.map((point) => [v.toX(point.x), v.toY(point.y)] as const);
    const closed = structure.kind === 'building';
    if (closed) {
      const xs = points.map(([x]) => x);
      const ys = points.map(([, y]) => y);
      for (let j = Math.floor(Math.min(...ys)); j <= Math.ceil(Math.max(...ys)); j++) {
        for (let i = Math.floor(Math.min(...xs)); i <= Math.ceil(Math.max(...xs)); i++) {
          if (inside(points, i, j)) raster.blend(i, j, [52, 50, 64], 0.85);
        }
      }
    }
    for (let k = 0; k < points.length - (closed ? 0 : 1); k++) {
      const [x0, y0] = points[k]!;
      const [x1, y1] = points[(k + 1) % points.length]!;
      raster.line(x0, y0, x1, y1, [200, 198, 210], 0.9, 2);
    }
  }
}

function inside(points: ReadonlyArray<readonly [number, number]>, x: number, y: number): boolean {
  let result = false;
  for (let a = 0, b = points.length - 1; a < points.length; b = a++) {
    const [xa, ya] = points[a]!;
    const [xb, yb] = points[b]!;
    if ((ya > y) !== (yb > y) && x < ((xb - xa) * (y - ya)) / (yb - ya) + xa) result = !result;
  }
  return result;
}

interface DeviceStyle {
  color?: (id: string) => Rgb;
  labels?: boolean;
  radius?: number;
}

/** The PA (a square with its axis), the reference (a ring), phones (discs), and external speakers. */
function devices(v: View, raster: Raster, style: DeviceStyle = {}): void {
  const radius = style.radius ?? 3;
  for (const device of v.scene.devices) {
    const x = v.toX(device.x);
    const y = v.toY(device.y);
    if (device.kind === 'pa') {
      continue;
    }
    if (device.kind === 'reference') {
      raster.ring(x, y, 4, WHITE, 0.9, 2);
      continue;
    }
    const color = style.color?.(device.id) ?? GREEN;
    if (device.external) {
      const source = sourceOf(device);
      const sx = v.toX(source.x);
      const sy = v.toY(source.y);
      raster.line(x, y, sx, sy, color, 0.7, 1);
      raster.rect(sx - 3, sy - 3, 7, 7, INK);
      raster.rect(sx - 2, sy - 2, 5, 5, color);
    }
    raster.disc(x, y, radius + 1, INK);
    raster.disc(x, y, radius, color);
    if (style.labels !== false) raster.text(x + radius + 3, y - 3, device.id, WHITE);
  }
  // The DJ set last, over every speaker around it: the party's reference point of propagation (and its
  // zero-latency source, or its look-ahead's), whatever its power.
  for (const device of v.scene.devices) {
    if (device.kind === 'pa') djMarker(v, raster, device, true);
  }
}

/**
 * The DJ set: an amber halo (the colour of its front in the GIFs), a square, its facing, and a label, so
 * it stands out among hundreds of speakers even when it is not the loudest of them.
 */
function djMarker(v: View, raster: Raster, device: Device, label: boolean): void {
  const x = v.toX(device.x);
  const y = v.toY(device.y);
  raster.ring(x, y, 13, INK, 0.7, 4);
  raster.ring(x, y, 12, AMBER, 0.95, 2);
  const rad = (device.facingDeg * Math.PI) / 180;
  raster.line(x, y, x + 18 * Math.sin(rad), y - 18 * Math.cos(rad), WHITE, 0.9, 2);
  raster.rect(x - 6, y - 6, 13, 13, INK);
  raster.rect(x - 5, y - 5, 11, 11, AMBER);
  raster.rect(x - 2, y - 2, 5, 5, INK);
  if (label) {
    raster.rect(x + 14, y + 3, 50, 12, INK, 0.75);
    raster.text(x + 16, y + 5, 'DJ SET', AMBER);
  }
}

/** A scale bar of `metres` in the bottom-left corner of a panel. */
function scaleBar(v: View, raster: Raster, metres: number): void {
  const length = metres / v.metresPerPixel;
  const y = v.height - 10;
  raster.rect(8, y - 12, length + 8, 18, INK, 0.6);
  raster.line(12, y, 12 + length, y, WHITE, 1, 2);
  raster.line(12, y - 3, 12, y + 3, WHITE);
  raster.line(12 + length, y - 3, 12 + length, y + 3, WHITE);
  raster.text(16, y - 10, `${metres} M`, WHITE);
}

// ---- figures -------------------------------------------------------------------------------------

interface PanelSpec {
  title: string;
  draw: (v: View) => Raster;
}

const MARGIN = 12;
const TITLE_H = 26;

/** Panels side by side, each titled, over a legend and a footer line. */
function figure(heading: string, v: View, panels: readonly PanelSpec[], legend: ((raster: Raster, x: number, y: number) => void) | null, footer: string): Raster {
  const width = MARGIN + panels.length * (v.width + MARGIN);
  const height = TITLE_H + 16 + v.height + (legend ? 44 : 8) + 18;
  const raster = new Raster(width, height, PANEL);
  raster.text(MARGIN, 8, heading, WHITE, 2);
  panels.forEach((panel, p) => {
    const x = MARGIN + p * (v.width + MARGIN);
    raster.text(x, TITLE_H + 4, panel.title, MUTED);
    raster.paste(panel.draw(v), x, TITLE_H + 16);
  });
  const below = TITLE_H + 16 + v.height + 8;
  if (legend) legend(raster, MARGIN, below);
  raster.text(MARGIN, height - 14, footer, MUTED);
  return raster;
}

function colorBar(stops: Stops, from: number, to: number, ticks: readonly number[], unit: string, label: string, width = 260) {
  return (raster: Raster, x: number, y: number) => {
    for (let i = 0; i < width; i++) raster.rect(x + i, y, 1, 12, ramp(stops, from + ((to - from) * i) / (width - 1)));
    for (const tick of ticks) {
      const tx = x + ((tick - from) / (to - from)) * (width - 1);
      raster.line(tx, y + 12, tx, y + 16, WHITE);
      const text = `${tick}`;
      raster.text(tx - textWidth(text) / 2, y + 19, text, WHITE);
    }
    raster.text(x + width + 10, y + 2, `${unit}  ${label}`, WHITE);
  };
}

function stateLegend(states: readonly string[], counts?: ReadonlyMap<string, number>) {
  return (raster: Raster, x: number, y: number) => {
    let cursor = x;
    let row = y;
    for (const state of states.filter((entry) => !counts || (counts.get(entry) ?? 0) > 0)) {
      const text = counts ? `${state} ${counts.get(state)}` : state;
      const width = 14 + textWidth(text) + 14;
      if (cursor > x && cursor + width > raster.width - MARGIN) {
        cursor = x;
        row += 14;
      }
      raster.disc(cursor + 5, row + 6, 5, STATE_COLORS[state] ?? MUTED);
      raster.text(cursor + 14, row + 3, text, WHITE);
      cursor += width;
    }
  };
}

function mapPanel(p: Planned, field: Grid, color: (value: number) => [Rgb, number] | null, style: DeviceStyle = {}) {
  return (v: View) => {
    const raster = terrain(v);
    overlay(v, raster, field, color);
    structures(v, raster);
    devices(v, raster, { color: (id) => STATE_COLORS[p.states.get(id) ?? 'unmeasured'] ?? MUTED, ...style });
    scaleBar(v, raster, 50);
    return raster;
  };
}

const spreadColor = (value: number): [Rgb, number] => [ramp(SPREAD, value), 0.6];
const echoColor = (value: number): [Rgb, number] | null => (value < -20 ? null : [ramp(ECHO, value), (60 + (140 * (value + 20)) / 20) / 255]);
const preEchoColor = (value: number): [Rgb, number] | null => (value < -20 ? null : [ramp(PRE_ECHO, value), (60 + (140 * (value + 20)) / 20) / 255]);
const levelColor = (value: number): [Rgb, number] => [ramp(LEVEL, value), 0.55];
const toneColor = (value: number): [Rgb, number] => [ramp(TONE, value), 0.6];
const addedColor = (value: number): [Rgb, number] | null => (value < 0.5 ? null : [ramp(ADDED, value), Math.min(0.8, 0.25 + value / 12)]);

/** `a − b` cell by cell. */
function difference(a: Grid, b: Grid): Grid {
  return { nx: a.nx, ny: a.ny, values: a.values.map((value, k) => value - b.values[k]!) };
}

const asMap = (record: Record<string, Playback>) => new Map(Object.entries(record));

function share(field: Grid, test: (value: number) => boolean): number {
  let count = 0;
  let total = 0;
  for (const value of field.values) {
    if (Number.isNaN(value)) continue;
    total++;
    if (test(value)) count++;
  }
  return total ? count / total : 0;
}

const pct = (value: number) => `${Math.round(value * 100)}%`;

/** Speakers whose plan cuts at least one band. */
const cutsOn = (p: Planned) => [...p.playback].filter(([id, play]) => id !== 'pa' && play.bandGainsDb?.some((gain) => gain !== null && gain < 0)).map(([id]) => id);

function hillMaps(hill: Planned): MapImage[] {
  const { scene, report } = hill;
  const v = view(scene, 400);
  const [nx, ny] = [100, 75];
  const none = asMap(report.playback.none);
  const estimated = asMap(report.playback.estimated);
  const pa = onlyPa(scene, hill.playback);
  const spread = { none: grid(scene, none, 'spreadMs', nx, ny), estimated: grid(scene, estimated, 'spreadMs', nx, ny), planned: grid(scene, hill.playback, 'spreadMs', nx, ny) };
  const echo = { none: grid(scene, none, 'echoDb', nx, ny), planned: grid(scene, hill.playback, 'echoDb', nx, ny), pa: grid(scene, pa, 'echoDb', nx, ny) };
  const preEcho = { none: grid(scene, none, 'preEchoDb', nx, ny), planned: grid(scene, hill.playback, 'preEchoDb', nx, ny), pa: grid(scene, pa, 'preEchoDb', nx, ny) };
  const level = { pa: grid(scene, pa, 'levelDb', nx, ny), estimated: grid(scene, estimated, 'levelDb', nx, ny), planned: grid(scene, hill.playback, 'levelDb', nx, ny) };
  const added = { estimated: difference(level.estimated, level.pa), planned: difference(level.planned, level.pa) };
  const phonesIn = (playback: ReadonlyMap<string, Playback>) => [...playback.keys()].filter((id) => id !== 'pa').join(', ');
  const tone = { pa: grid(scene, pa, 'toneDb', nx, ny), planned: grid(scene, hill.playback, 'toneDb', nx, ny) };
  const within2 = (field: Grid) => pct(share(field, (value) => value <= 2));
  const echoes = (field: Grid) => pct(share(field, (value) => value >= -10));
  const states = ['aligned', 'wavefront', 'late', 'excluded', 'unmeasured'];
  const legendStates = stateLegend(states);
  const images: MapImage[] = [
    {
      file: 'hill-spread.png', title: 'Hill: sync spread',
      caption: `How far apart the speakers a listener hears (within 10 dB of the loudest) arrive, at 1 kHz. Without alignment every phone plays at once; §3 aligns everything for the dance floor from the calibration round; §9 plans every speaker from what the microphones measured together. Spread ≤ 2 ms over ${within2(spread.none)}, ${within2(spread.estimated)}, and ${within2(spread.planned)} of the hill. §3 is greener because fewer phones play: only those whose distance to the dance floor it measured (${phonesIn(estimated)}), where §9 plays ${phonesIn(hill.playback)}. A §9 phone is in step with the PA downstream of itself; upstream, a hundred metres off, it arrives about 200 ms after the PA and within 10 dB of it (the Bluetooth speaker of p8 south-west of the hill): the red areas. No microphone listens there, so the planner cannot see it to equalize (P2P §56.4 verifies at microphones only).`,
      bytes: encodePng(figure('HILL: SYNC SPREAD', v, [
        { title: `NO ALIGNMENT (<=2 MS: ${within2(spread.none)})`, draw: mapPanel(hill, spread.none, spreadColor) },
        { title: `§3 FOR THE DANCE FLOOR (${within2(spread.estimated)})`, draw: mapPanel(hill, spread.estimated, spreadColor) },
        { title: `§9 PLANNED (${within2(spread.planned)})`, draw: mapPanel(hill, spread.planned, spreadColor) },
      ], colorBar(SPREAD, 0, 12, [0, 2, 5, 10], 'MS', 'GREEN 0 - YELLOW 2 - RED >= 10'), 'DOTS: PLANNER STATE OF EACH PHONE. SEEDED HILL, CLOCK SYNC 0.3 X RESIDUALS.')),
    },
    {
      file: 'hill-echo.png', title: 'Hill: echo risk',
      caption: `A copy of the program more than 50 ms after the first, within 20 dB of the loudest (yellow −20 dB, red 0 dB). Strong echoes (within 10 dB) cover ${echoes(echo.pa)} of the hill with the PA alone, ${echoes(echo.none)} with every phone playing at once, and ${echoes(echo.planned)} with the §9 plans. Strong pre-echoes (a copy within 10 dB more than 20 ms before the loudest, so the louder sound comes second, P2P §59): ${echoes(preEcho.pa)}, ${echoes(preEcho.none)} and ${echoes(preEcho.planned)}.`,
      bytes: encodePng(figure('HILL: ECHO RISK', v, [
        { title: `PA ALONE (STRONG: ${echoes(echo.pa)})`, draw: mapPanel(hill, echo.pa, echoColor) },
        { title: `NO ALIGNMENT (${echoes(echo.none)})`, draw: mapPanel(hill, echo.none, echoColor) },
        { title: `§9 PLANNED (${echoes(echo.planned)})`, draw: mapPanel(hill, echo.planned, echoColor) },
      ], colorBar(ECHO, -20, 0, [-20, -10, 0], 'DB', 'LATE COPY OVER THE LOUDEST'), 'ECHO: A COPY > 50 MS LATE WITHIN 20 DB. STRONG: WITHIN 10 DB.')),
    },
    {
      file: 'hill-level.png', title: 'Hill: level regulation',
      caption: `The music level with the PA alone, and what the phones add to it (dB over the PA alone, 1 kHz). §3 attenuates every phone by its distance to the dance floor (gains ≤ 0, never below −24 dB). The §9 planner cuts a band only where a speaker intrudes at a microphone, off the appointment there (P2P §56.4): on the hill ${cutsOn(hill).length ? `it cuts ${cutsOn(hill).join(', ')}` : 'no microphone hears an intruder, so its phones play at the level their users set'}. The phones add 3 dB or more over ${pct(share(added.planned, (value) => value >= 3))} of the hill with the §9 plans and ${pct(share(added.estimated, (value) => value >= 3))} with §3's gains: they matter only next to themselves, and where no microphone listens (south-west of the hill, the meadow's Bluetooth speaker) the planner cannot see what they add.`,
      bytes: encodePng(figure('HILL: LEVEL REGULATION', v, [
        { title: 'PA ALONE (DB SPL)', draw: mapPanel(hill, level.pa, levelColor) },
        { title: 'ADDED BY PHONES, §3 GAINS (DB)', draw: mapPanel(hill, added.estimated, addedColor) },
        { title: 'ADDED BY PHONES, §9 PLANS (DB)', draw: mapPanel(hill, added.planned, addedColor) },
      ], (raster, x, y) => {
        colorBar(LEVEL, 50, 115, [50, 80, 100, 115], 'DB SPL', '')(raster, x, y);
        colorBar(ADDED, 0, 12, [0, 3, 6, 12], 'DB', 'ADDED')(raster, x + v.width + MARGIN, y);
      }, 'LEVEL AT 1 KHZ, LISTENER 1.6 M ABOVE THE GROUND. COMPENSATION NEVER AMPLIFIES.')),
    },
    {
      file: 'hill-tone.png', title: 'Hill: tone',
      caption: 'Treble (8 kHz) minus bass (100 Hz) for a program equal in both: blue is dull (air, walls, diffraction over the hill), green faithful, yellow thin (phones play no bass). Behind the buildings only the bass comes through.',
      bytes: encodePng(figure('HILL: TONE', v, [
        { title: 'PA ALONE', draw: mapPanel(hill, tone.pa, toneColor) },
        { title: '§9 PLANNED', draw: mapPanel(hill, tone.planned, toneColor) },
      ], colorBar(TONE, -30, 12, [-30, -12, 0, 12], 'DB', 'TREBLE MINUS BASS'), 'TONE: 8 KHZ MINUS 100 HZ AT EACH LISTENER.')),
    },
    {
      file: 'hill-calibration.png', title: 'Hill: calibration round',
      caption: calibrationCaption(report),
      bytes: encodePng(figure('HILL: CALIBRATION ROUND', view(scene, 640), [
        { title: `CODED ANNOUNCES, ${report.slots} SLOTS, ${pct(report.detectionRate)} OF LINKS DETECTED`, draw: (w) => calibrationPanel(hill, w) },
      ], (raster, x, y) => {
        let cursor = x;
        for (const [color, text] of [[GREEN, 'TWO-WAY'], [BLUE, 'ONE-WAY'], [RED, 'REJECTED BY GPS GATE'], [WHITE, 'X ESTIMATED POSITION']] as const) {
          raster.rect(cursor, y + 5, 16, 3, color);
          cursor += 22 + raster.text(cursor + 22, y + 2, text, WHITE) + 16;
        }
        legendStates(raster, x, y + 20);
      }, 'LINE LABELS: RANGE ERROR IN CM. DOTS: PLANNER STATE.')),
    },
  ];
  images.push(appointmentMap(hill, 'hill', 'HILL', 400));
  images.push({
    file: 'hill-wavefront.gif', title: 'Hill: sound fronts',
    caption: "Every playing speaker\'s direct sound spreading over the hill (amber: the PA, cyan: phones; brightness is the level relative to the loudest arrival there, within 20 dB). Left, every phone plays at once and its sound runs ahead of the PA\'s; right, with the §9 plans each phone waits until the PA\'s front reaches it and the two fronts leave together.",
    bytes: wavefrontGif(scene, [['NO ALIGNMENT', none], ['§9 PLANNED', hill.playback]], 360, 1.15, 0.02, 'HILL'),
  });
  return images;
}

function calibrationCaption(report: CalibrationReport): string {
  const ranged = report.pairs.filter((pair) => pair.estimatedM !== null && !pair.rejected);
  const errors = ranged.map((pair) => Math.abs(pair.errorM!)).sort((a, b) => a - b);
  const median = errors.length ? errors[errors.length >> 1]! : 0;
  return `The seeded hill's round: coded announces in ${report.slots} slots detect ${pct(report.detectionRate)} of emitter–receiver combinations; ${ranged.length} of ${report.pairs.length} pairs are ranged (${ranged.filter((pair) => pair.method === 'two-way').length} two-way), median error ${Math.round(median * 100)} cm, ${report.announce?.misidentified ?? 0} detections naming the wrong speaker. Crosses mark each device's estimated position (SMACOF, then Procrustes onto GPS).`;
}

function calibrationPanel(p: Planned, v: View): Raster {
  const raster = terrain(v);
  structures(v, raster);
  const at = (id: string) => p.scene.devices.find((device) => device.id === id)!;
  for (const pair of p.report.pairs) {
    const a = at(pair.a);
    const b = at(pair.b);
    const ranged = pair.estimatedM !== null;
    if (!ranged && !pair.rejected) continue;
    const color = pair.rejected ? RED : pair.method === 'two-way' ? GREEN : BLUE;
    raster.line(v.toX(a.x), v.toY(a.y), v.toX(b.x), v.toY(b.y), color, 0.85, 2, pair.rejected ? 5 : 0);
    if (ranged && !pair.rejected && pair.errorM !== null) {
      const text = `${Math.round(Math.abs(pair.errorM) * 100)}`;
      const mx = (v.toX(a.x) + v.toX(b.x)) / 2;
      const my = (v.toY(a.y) + v.toY(b.y)) / 2;
      raster.rect(mx - textWidth(text) / 2 - 2, my - 5, textWidth(text) + 3, 10, INK, 0.75);
      raster.text(mx - textWidth(text) / 2, my - 3, text, color);
    }
  }
  devices(v, raster, { color: (id) => STATE_COLORS[p.states.get(id) ?? 'unmeasured'] ?? MUTED, radius: 4 });
  for (const device of p.report.devices) {
    const { x, y } = device.position.estimated;
    const px = v.toX(x);
    const py = v.toY(y);
    raster.line(px - 4, py - 4, px + 4, py + 4, WHITE, 0.9, 1);
    raster.line(px - 4, py + 4, px + 4, py - 4, WHITE, 0.9, 1);
  }
  scaleBar(v, raster, 50);
  return raster;
}

// ---- the garden ----------------------------------------------------------------------------------

function gardenMaps(garden: Planned, delaysOnly: Planned): MapImage[] {
  const { scene } = garden;
  const v = view(scene, 360);
  const [nx, ny] = [90, 78];
  const pa = onlyPa(scene, garden.playback);
  const echo = { pa: grid(scene, pa, 'echoDb', nx, ny), delaysOnly: grid(scene, delaysOnly.playback, 'echoDb', nx, ny), planned: grid(scene, garden.playback, 'echoDb', nx, ny) };
  const preEcho = { pa: grid(scene, pa, 'preEchoDb', nx, ny), delaysOnly: grid(scene, delaysOnly.playback, 'preEchoDb', nx, ny), planned: grid(scene, garden.playback, 'preEchoDb', nx, ny) };
  const level = { pa: grid(scene, pa, 'levelDb', nx, ny), planned: grid(scene, garden.playback, 'levelDb', nx, ny) };
  const echoes = (field: Grid) => pct(share(field, (value) => value >= -10));
  const playing = (p: Planned) => [...p.playback.keys()].filter((id) => id !== 'pa');
  const cuts = playing(garden).filter((id) => garden.playback.get(id)?.bandGainsDb?.some((gain) => gain !== null && gain < 0));
  const images: MapImage[] = [
    {
      file: 'garden-echo.png', title: 'Garden: guests\' loudspeakers and echoes',
      caption: `Strong echoes (a copy over 50 ms late within 10 dB) with the PA alone (${echoes(echo.pa)} of the garden), with the planner's delays only (\`equalize: false\`: ${playing(delaysOnly).join(', ') || 'no guest'} playing, ${echoes(echo.delaysOnly)}), and with the appointment field and per-band equalization (${playing(garden).join(', ') || 'no guest'} playing, band cuts on ${cuts.join(', ') || 'none'}: ${echoes(echo.planned)}). Strong pre-echoes (a copy within 10 dB more than 20 ms before the loudest, P2P §59): ${echoes(preEcho.pa)}, ${echoes(preEcho.delaysOnly)} and ${echoes(preEcho.planned)}. The first §9 slice, with neither the echo guard nor equalization, planned six guests and left strong echoes on about 69 % (see simulator/AGENTS.md).`,
      bytes: encodePng(figure('GARDEN: ECHO RISK', v, [
        { title: `PA ALONE (STRONG: ${echoes(echo.pa)})`, draw: mapPanel(garden, echo.pa, echoColor) },
        { title: `DELAYS ONLY (${echoes(echo.delaysOnly)})`, draw: mapPanel(delaysOnly, echo.delaysOnly, echoColor) },
        { title: `WITH EQUALIZATION (${echoes(echo.planned)})`, draw: mapPanel(garden, echo.planned, echoColor) },
      ], colorBar(ECHO, -20, 0, [-20, -10, 0], 'DB', 'LATE COPY OVER THE LOUDEST'), 'SQUARES: GUESTS\' LOUDSPEAKERS ON THEIR PHONES. DOTS: PLANNER STATE.')),
    },
    {
      file: 'garden-level.png', title: 'Garden: level',
      caption: `Music level at 1 kHz with the PA alone and with the planned guests on their plans' band gains (${cuts.length ? `cuts on ${cuts.join(', ')}` : 'no cuts'}). Gains only ever attenuate; the echo-safe level of each kind of speaker is in simulator/RESULTS.md, "Speakers against the PA".`,
      bytes: encodePng(figure('GARDEN: LEVEL', v, [
        { title: 'PA ALONE', draw: mapPanel(garden, level.pa, levelColor) },
        { title: 'PA + PLANNED GUESTS', draw: mapPanel(garden, level.planned, levelColor) },
      ], colorBar(LEVEL, 50, 115, [50, 80, 100, 115], 'DB SPL', 'BLUE 50 - GREEN 80 - YELLOW 100 - RED 115'), 'LEVEL AT 1 KHZ.')),
    },
    appointmentMap(garden, 'garden', 'GARDEN', 300),
  ];
  // The guests join one at a time, each on its plan: the echo map after each.
  const frames: Raster[] = [];
  const order = ['pa', ...playing(garden)];
  for (let n = 1; n <= order.length; n++) {
    const subset = new Map(order.slice(0, n).map((id) => [id, garden.playback.get(id)!]));
    const field = grid(scene, subset, 'echoDb', 60, 52);
    const name = scene.devices.find((device) => device.id === order[n - 1])!.name.toUpperCase();
    const title = n === 1 ? 'PA ALONE' : `+ ${order[n - 1]!.toUpperCase()} ${name}`;
    frames.push(figure('GARDEN: GUESTS JOIN ONE BY ONE', v, [
      { title: `${title} (STRONG ECHO: ${echoes(field)})`, draw: mapPanel({ ...garden, states: new Map([...garden.states].filter(([id]) => subset.has(id))) }, field, echoColor) },
    ], colorBar(ECHO, -20, 0, [-20, -10, 0], 'DB', 'ECHO RISK'), 'EACH GUEST ON ITS §9 PLAN AND BAND GAINS.'));
  }
  images.push({
    file: 'garden-guests.gif', title: 'Garden: guests join one by one',
    caption: 'The echo-risk map as each guest speaker the planner kept joins the PA, on its §9 delay and band gains.',
    bytes: encodeGif(frames, 140, 300),
  });
  return images;
}

// ---- the appointment field ("the waving delay", P2P §56) ------------------------------------------

/**
 * Each listener's local "now" (P2P §56.2): the energy-weighted mean of the first arrivals it hears at
 * 1 kHz (within 20 dB of the loudest), minus the PA's own arrival there, in seconds. Zero where the PA's
 * cone rules (the DJ zone); the waves around it are where other speakers carry the sound.
 */
function appointmentGrid(scene: Scene, playback: ReadonlyMap<string, Playback>, nx: number, ny: number): Grid {
  const { bounds } = scene.terrain;
  const pa = scene.devices.find((device) => device.kind === 'pa')!;
  const values = new Float64Array(nx * ny).fill(NaN);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const point = onGround(scene.terrain, bounds.minX + ((i + 0.5) / nx) * (bounds.maxX - bounds.minX), bounds.minY + ((j + 0.5) / ny) * (bounds.maxY - bounds.minY), LISTENER_HEIGHT_M);
      const first = new Map<string, { timeS: number; levelDb: number }>();
      for (const arrival of arrivalsAt(scene, playback, point, undefined, {})) {
        if (!isPrimary(arrival.kind as Path['kind'])) continue;
        const current = first.get(arrival.deviceId);
        if (!current || arrival.timeS < current.timeS) first.set(arrival.deviceId, { timeS: arrival.timeS, levelDb: Math.max(arrival.levelDb, current?.levelDb ?? -Infinity) });
      }
      const cone = first.get(pa.id);
      if (!cone || first.size === 0) continue;
      const loudest = Math.max(...[...first.values()].map((entry) => entry.levelDb));
      let weight = 0;
      let sum = 0;
      for (const entry of first.values()) {
        if (entry.levelDb < loudest - 20) continue;
        const power = 10 ** ((entry.levelDb - loudest) / 10);
        weight += power;
        sum += power * entry.timeS;
      }
      values[j * nx + i] = sum / weight - (cone.timeS - (playback.get(pa.id)?.timingErrorS ?? 0));
    }
  }
  return { nx, ny, values };
}

/** Behind the PA's cone (blue) or after it (red), milliseconds. */
const APPOINTMENT: Stops = [[-40, BLUE], [-5, [150, 190, 250]], [0, WHITE], [5, [250, 200, 150]], [40, RED]];

function appointmentMap(p: Planned, file: string, heading: string, width: number): MapImage {
  const { scene } = p;
  const v = view(scene, width);
  const field = appointmentGrid(scene, p.playback, 72, Math.round((72 * v.height) / v.width));
  const ms = Array.from(field.values).filter((value) => !Number.isNaN(value)).map((value) => value * 1000);
  const within = (limit: number) => pct(ms.filter((value) => Math.abs(value) <= limit).length / Math.max(1, ms.length));
  const heat = (w: View) => {
    const raster = terrain(w);
    overlay(w, raster, { ...field, values: field.values.map((value) => value * 1000) }, (value) => [ramp(APPOINTMENT, value), 0.75]);
    structures(w, raster);
    devices(w, raster, { color: (id) => STATE_COLORS[p.states.get(id) ?? 'unmeasured'] ?? MUTED });
    scaleBar(w, raster, 50);
    return raster;
  };
  const surface = (w: View) => surfacePanel(w, field, 40);
  return {
    file: `${file}-appointment.png`, title: `${heading[0]}${heading.slice(1).toLowerCase()}: the appointment field (the waving delay)`,
    caption: `The listeners' local "now" under the plans (P2P §56): at every point the energy-weighted mean of the first arrivals heard at 1 kHz, minus the PA's own arrival there. It is 0 where the PA's zero-latency cone rules (the DJ zone) and waves around the speakers that carry the sound elsewhere: rising (red, later) upstream of a speaker, dipping (blue, earlier) where a speaker leads the masked PA. Left, seen from above; right, the same surface in relief (height: milliseconds against the cone). Within ±1 ms of the cone over ${within(1)} of the ${file === 'hill' ? 'hill' : 'lawn'}, within ±5 ms over ${within(5)}.`,
    bytes: encodePng(figure(`${heading}: THE APPOINTMENT FIELD`, v, [
      { title: 'LOCAL NOW MINUS THE PA CONE, FROM ABOVE', draw: heat },
      { title: 'THE SAME SURFACE IN RELIEF', draw: surface },
    ], colorBar(APPOINTMENT, -40, 40, [-40, -5, 0, 5, 40], 'MS', 'EARLIER - ON THE CONE - LATER'), 'ENERGY-WEIGHTED FIRST ARRIVALS AT 1 KHZ, WITHIN 20 DB OF THE LOUDEST.')),
  };
}

/**
 * A wireframe of z = field (ms, clamped to ±`clampMs`) over the venue, seen obliquely from the south:
 * the "waving delay" surface. Lines are drawn back to front, coloured by height.
 */
function surfacePanel(v: View, field: Grid, clampMs: number): Raster {
  const raster = new Raster(v.width, v.height, [18, 17, 26]);
  const { nx, ny } = field;
  const scale = (v.width * 0.8) / Math.max(nx, ny * 0.9);
  const lift = (v.height * 0.28) / clampMs;
  const project = (i: number, j: number, z: number) => [
    v.width / 2 + (i - nx / 2) * scale * 0.95 - (j - ny / 2) * scale * 0.25,
    v.height * 0.62 - (j - ny / 2) * scale * 0.45 - z * lift,
  ] as const;
  const at = (i: number, j: number) => {
    const value = field.values[j * nx + i]!;
    return Number.isNaN(value) ? NaN : Math.max(-clampMs, Math.min(clampMs, value * 1000));
  };
  for (let j = ny - 1; j >= 0; j--) {
    for (let i = 0; i < nx; i++) {
      const z = at(i, j);
      if (Number.isNaN(z)) continue;
      const [x0, y0] = project(i, j, z);
      for (const [di, dj] of [[1, 0], [0, 1]] as const) {
        if (i + di >= nx || j + dj >= ny) continue;
        const z1 = at(i + di, j + dj);
        if (Number.isNaN(z1)) continue;
        const [x1, y1] = project(i + di, j + dj, z1);
        raster.line(x0, y0, x1, y1, ramp(APPOINTMENT, (z + z1) / 2), 0.85);
      }
    }
  }
  raster.text(8, v.height - 14, `HEIGHT: +/-${clampMs} MS. SOUTH IN FRONT.`, MUTED);
  return raster;
}

// ---- the festival --------------------------------------------------------------------------------

// ---- late and early copies ------------------------------------------------------------------------

/**
 * Late copies (the echo: over 50 ms after the first) and early ones (the pre-echo: over 20 ms before the
 * loudest, P2P §59) at 1 kHz with reflections, against the loudest arrival, on an nx × ny grid, where the
 * loudest reaches `audibleDb`; NaN elsewhere.
 */
function copyGrids(scene: Scene, playback: ReadonlyMap<string, Playback>, nx: number, ny: number, audibleDb: number): { echo: Grid; pre: Grid } {
  const { bounds } = scene.terrain;
  const echo = new Float64Array(nx * ny).fill(NaN);
  const pre = new Float64Array(nx * ny).fill(NaN);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const point = onGround(scene.terrain, bounds.minX + ((i + 0.5) / nx) * (bounds.maxX - bounds.minX), bounds.minY + ((j + 0.5) / ny) * (bounds.maxY - bounds.minY), LISTENER_HEIGHT_M);
      const metrics = metricsFor(arrivalsAt(scene, playback, point));
      if (!(metrics.levelDb >= audibleDb)) continue;
      echo[j * nx + i] = Number.isFinite(metrics.echoDb) ? metrics.echoDb : NO_ECHO_DB;
      pre[j * nx + i] = Number.isFinite(metrics.preEchoDb) ? metrics.preEchoDb : NO_ECHO_DB;
    }
  }
  return { echo: { nx, ny, values: echo }, pre: { nx, ny, values: pre } };
}

/** `field` on the party ground only (cells within PARTY_GROUND_M of a phone), NaN elsewhere. */
function partyGroundOf(scene: Scene, field: Grid): Grid {
  const { bounds } = scene.terrain;
  const phones = scene.devices.filter((device) => device.kind === 'phone');
  return { ...field, values: field.values.map((value, k) => {
    const x = bounds.minX + ((k % field.nx) + 0.5) / field.nx * (bounds.maxX - bounds.minX);
    const y = bounds.minY + (Math.floor(k / field.nx) + 0.5) / field.ny * (bounds.maxY - bounds.minY);
    return phones.some((device) => Math.hypot(device.x - x, device.y - y) <= PARTY_GROUND_M) ? value : NaN;
  }) };
}

/** A late- or early-copy overlay, with every device coloured by its planner state. */
const copiesPanel = (states: ReadonlyMap<string, string>, field: Grid, color: (value: number) => [Rgb, number] | null, scaleM: number) => (w: View) => {
  const raster = terrain(w);
  overlay(w, raster, field, color);
  structures(w, raster);
  devices(w, raster, { color: (id) => STATE_COLORS[states.get(id) ?? 'unmeasured'] ?? MUTED, labels: false, radius: 1.5 });
  scaleBar(w, raster, scaleM);
  return raster;
};

/** Both copy colour bars side by side, each under its panel of a figure of two panels `width` wide. */
const copiesLegend = (width: number) => (raster: Raster, x: number, y: number) => {
  const bar = (label: string) => Math.min(260, width - textWidth(`DB  ${label}`) - 16);
  colorBar(ECHO, -20, 0, [-20, -10, 0], 'DB', 'LATE COPY', bar('LATE COPY'))(raster, x, y);
  colorBar(PRE_ECHO, -20, 0, [-20, -10, 0], 'DB', 'EARLY COPY', bar('EARLY COPY'))(raster, x + width + MARGIN, y);
};

function festivalMaps(festival: Planned): MapImage[] {
  const { scene } = festival;
  const v = view(scene, 480);
  const pa = scene.devices.find((device) => device.kind === 'pa')!;
  const phones = scene.devices.filter((device) => device.kind === 'phone');
  const counts = new Map<string, number>();
  for (const phone of phones) {
    const state = festival.states.get(phone.id) ?? 'unmeasured';
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  const rings = [50, 150, 300, 500, 700, 1_030];
  const base = (w: View) => {
    const raster = terrain(w);
    structures(w, raster);
    for (const radius of rings) {
      raster.ring(w.toX(pa.x), w.toY(pa.y), radius / w.metresPerPixel, WHITE, 0.25, 1);
      raster.text(w.toX(pa.x) + radius / w.metresPerPixel * 0.7071 + 2, w.toY(pa.y) - radius / w.metresPerPixel * 0.7071 - 8, `${radius}`, MUTED);
    }
    return raster;
  };
  const states = ['aligned', 'wavefront', 'relay', 'late', 'excluded', 'infeasible', 'unmeasured'];
  const legend = stateLegend(states, counts);
  const images: MapImage[] = [{
    file: 'festival-delivery.png', title: 'Festival: who plays',
    caption: `The 130-phone festival planned in process (oracle calibration per band, \`${scene.network.mode}\` delivery over \`${scene.network.transport}\`${scene.network.booth ? ', the booth link serving the phones nearest the DJ laptop' : ''}): the DJ set waits ${Math.round((festival.plan.delays.get(pa.id) ?? 0) * 1000)} ms for its nearest phones' delivery (PROTOCOL §10.7, at most ${scene.paLookaheadS * 1000} ms), so the dance floor plays with it; ${counts.get('late') ?? 0} phones are still late (the DJ set covers them), ${counts.get('wavefront') ?? 0} play on the PA's wavefront, ${counts.get('aligned') ?? 0} are aligned with measured neighbours, ${counts.get('relay') ?? 0} relay (P2P §57: at most 1.5 s where the PA still carries, the plateau in the parking lot where it is faint), and ${counts.get('excluded') ?? 0} are excluded (lowered to −24 dB and still in conflict; groups of friends are otherwise lowered, not excluded). Rings every band of distance from the PA, in metres.`,
    bytes: encodePng(figure('FESTIVAL: WHO PLAYS', v, [{
      title: '130 PHONES BY PLANNER STATE',
      draw: (w) => {
        const raster = base(w);
        devices(w, raster, { color: (id) => STATE_COLORS[festival.states.get(id) ?? 'unmeasured'] ?? MUTED, labels: false, radius: 2.5 });
        scaleBar(w, raster, 200);
        return raster;
      },
    }], legend, 'OFFLOAD OVER DATAGRAMS, 3 S BUDGET.')),
  }];
  // Late and early copies over the field, with the plans and with the PA alone.
  const copiesView = view(scene, 300);
  const copies = copyGrids(scene, festival.playback, 90, 120, AUDIBLE_DB);
  const paCopies = copyGrids(scene, onlyPa(scene, festival.playback), 90, 120, AUDIBLE_DB);
  const strongOn = (field: Grid) => pct(share(partyGroundOf(scene, field), (value) => value >= -10));
  images.push({
    file: 'festival-echo.png', title: 'Festival: echoes and pre-echoes',
    caption: `Late copies (left: a copy more than 50 ms after the first, within 20 dB of the loudest arrival; red within 10 dB) and early ones (right: a copy within 20 dB of the loudest that comes more than 20 ms before it, so the louder sound comes second, P2P §59; magenta within 10 dB) under the plans, at 1 kHz with reflections, where anything is heard above ${AUDIBLE_DB} dB. On the party ground (within ${PARTY_GROUND_M} m of a phone) strong echoes cover ${strongOn(copies.echo)} (${strongOn(paCopies.echo)} with the PA alone) and strong pre-echoes ${strongOn(copies.pre)} (${strongOn(paCopies.pre)}). Phones relaying at the 1.5 s ceiling play before the PA's front reaches them; where the PA is still the louder sound around them, its listeners hear the phone first and the PA second.`,
    bytes: encodePng(figure('FESTIVAL: ECHOES AND PRE-ECHOES', copiesView, [
      { title: `LATE COPIES (STRONG: ${strongOn(copies.echo)})`, draw: copiesPanel(festival.states, copies.echo, echoColor, 200) },
      { title: `EARLY COPIES (STRONG: ${strongOn(copies.pre)})`, draw: copiesPanel(festival.states, copies.pre, preEchoColor, 200) },
    ], copiesLegend(copiesView.width), 'AT 1 KHZ, WITH REFLECTIONS. DOTS: PLANNER STATE.')),
  });
  // The PA's first arrival on a grid, then its front and every phone starting when it passes.
  const [nx, ny] = [160, 200];
  const arrival = paArrivalGrid(scene, pa.id, nx, ny);
  const step = 0.05;
  const frames: Raster[] = [];
  const background = base(v);
  devices({ ...v, scene: { ...scene, devices: [pa] } }, background);
  const start = new Map([...festival.plan.delays].map(([id, delay]) => [id, delay + (festival.playback.get(id)?.timingErrorS ?? 0)]));
  // How far each phone's front carries in each direction: every band it plays, after its plan's gains, and its aim.
  const reach = frontReaches(scene, festival.playback);
  for (let t = 0; t <= 3.0001; t += step) {
    const raster = background.clone();
    frontLayer(v, raster, arrival, t, Math.max(FRONT_TRAIL_S, (0.9 * v.metresPerPixel * 2.5) / 343), AMBER);
    for (const phone of phones) {
      const x = v.toX(phone.x);
      const y = v.toY(phone.y);
      const state = festival.states.get(phone.id) ?? 'unmeasured';
      const begin = start.get(phone.id);
      if (begin !== undefined && t >= begin) {
        // The front grows at the speed of sound and fades out where its level reaches the floor.
        const carry = reach.get(phone.id);
        if (carry) frontRing(v, raster, x, y, (t - begin) * 343, carry, 2);
        raster.disc(x, y, 3, CYAN);
      } else {
        raster.disc(x, y, 2.5, STATE_COLORS[state] ?? MUTED, state === 'late' || state === 'infeasible' || state === 'excluded' ? 1 : 0.45);
      }
    }
    frames.push(figure('FESTIVAL: PLAYING ON THE PA\'S WAVEFRONT', v, [{ title: `T = ${t.toFixed(2)} S AFTER THE PA`, draw: () => raster }],
      stateLegend(['aligned', 'wavefront', 'relay', 'late', 'excluded', 'infeasible']), 'AMBER: THE PA\'S FRONT. CYAN: A PHONE STARTS AT ITS PLANNED DELAY.'));
  }
  images.push({
    file: 'festival-wavefront.gif', title: 'Festival: playing on the wavefront',
    caption: "The PA\'s sound front leaving the stage (amber) and each phone starting to play at its planned delay (cyan), its own front growing at the speed of sound and fading out where its level (its loudspeaker, its owner\'s volume, its plan\'s band gains, and its aim and pattern in each direction) falls to 60 dB. Near the stage phones start as the front passes them; beyond about 500 m they start at 1.5 s at the latest (the relay field, P2P §57), ahead of the front, with the bands the PA still carries there cut, and the parking lot relays at 0.6 s. Phones in the live zone stay orange (late: the PA covers them).",
    bytes: encodeGif(frames, 10, 250),
  });
  return images;
}

/** First primary arrival of one speaker at every grid cell (seconds after it plays; NaN where silent). */
function paArrivalGrid(scene: Scene, id: string, nx: number, ny: number): Grid {
  const playback = new Map([[id, { delayS: 0, gainDb: 0, timingErrorS: 0 }]]);
  const { bounds } = scene.terrain;
  const values = new Float64Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const point = onGround(scene.terrain, bounds.minX + ((i + 0.5) / nx) * (bounds.maxX - bounds.minX), bounds.minY + ((j + 0.5) / ny) * (bounds.maxY - bounds.minY), LISTENER_HEIGHT_M);
      const first = arrivalsAt(scene, playback, point, undefined, {}).filter((arrival) => isPrimary(arrival.kind as Path['kind']));
      values[j * nx + i] = first.length ? Math.min(...first.map((arrival) => arrival.timeS)) : NaN;
    }
  }
  return { nx, ny, values };
}

function frontLayer(v: View, raster: Raster, arrival: Grid, t: number, trailS: number, color: Rgb): void {
  const { bounds } = v.scene.terrain;
  for (let j = 0; j < v.height; j++) {
    for (let i = 0; i < v.width; i++) {
      const x = bounds.minX + ((i + 0.5) / v.width) * (bounds.maxX - bounds.minX);
      const y = bounds.maxY - ((j + 0.5) / v.height) * (bounds.maxY - bounds.minY);
      const at = sample(v.scene, arrival, x, y);
      if (Number.isNaN(at) || t < at) continue;
      raster.blend(i, j, color, FRONT_ALPHA * Math.exp(-(t - at) / trailS));
    }
  }
}

// ---- sound fronts of every speaker ---------------------------------------------------------------

/**
 * Side-by-side panels of every playing speaker's direct-sound front: a speaker's first primary arrival
 * at each cell, plus its playback delay and timing error; brightness by its level against the loudest
 * arrival there (within 20 dB), with a short trail behind the front.
 */
function wavefrontGif(scene: Scene, modes: ReadonlyArray<readonly [string, ReadonlyMap<string, Playback>]>, width: number, durationS: number, stepS: number, name: string): Uint8Array {
  const v = view(scene, width);
  const [nx, ny] = [Math.round(width / 2), Math.round(v.height / 2)];
  const { bounds } = scene.terrain;
  const ids = [...new Set(modes.flatMap(([, playback]) => [...playback.keys()]))];
  // Per speaker and cell: the path's arrival time (without delay) and level.
  const base = new Map(ids.map((id) => [id, { time: new Float64Array(nx * ny).fill(NaN), level: new Float64Array(nx * ny).fill(-Infinity) }]));
  const zero = new Map(ids.map((id) => [id, { delayS: 0, gainDb: 0, timingErrorS: 0 }]));
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const point = onGround(scene.terrain, bounds.minX + ((i + 0.5) / nx) * (bounds.maxX - bounds.minX), bounds.minY + ((j + 0.5) / ny) * (bounds.maxY - bounds.minY), LISTENER_HEIGHT_M);
      for (const arrival of arrivalsAt(scene, zero, point, undefined, {})) {
        if (!isPrimary(arrival.kind as Path['kind'])) continue;
        const entry = base.get(arrival.deviceId)!;
        const k = j * nx + i;
        if (Number.isNaN(entry.time[k]!) || arrival.timeS < entry.time[k]!) entry.time[k] = arrival.timeS;
        entry.level[k] = Math.max(entry.level[k]!, arrival.levelDb);
      }
    }
  }
  const backgrounds = modes.map(() => {
    const raster = terrain(v);
    structures(v, raster);
    return raster;
  });
  const frames: Raster[] = [];
  const kindOf = (id: string) => scene.devices.find((device) => device.id === id)!.kind;
  for (let t = 0; t <= durationS + 1e-9; t += stepS) {
    const panels = modes.map(([title, playback], m) => ({
      title: `${title}  T = ${Math.round(t * 1000)} MS`,
      draw: () => {
        const raster = backgrounds[m]!.clone();
        for (let j = 0; j < v.height; j++) {
          for (let i = 0; i < v.width; i++) {
            const ci = Math.min(nx - 1, Math.floor((i / v.width) * nx));
            const cj = Math.min(ny - 1, Math.floor(((v.height - 1 - j) / v.height) * ny));
            const k = cj * nx + ci;
            const heard = [...playback].flatMap(([id, play]) => {
              const gain = playbackGainDb(play, PROGRAM_FREQUENCY_HZ);
              const entry = base.get(id)!;
              return gain === null ? [] : [{ id, level: entry.level[k]! + gain, timeS: entry.time[k]! + play.delayS + play.timingErrorS }];
            });
            const loudest = Math.max(-Infinity, ...heard.map((entry) => entry.level));
            glow(raster, i, j, heard.map((entry) => ({ timeS: entry.timeS, weight: frontWeight(entry.level, loudest), color: kindOf(entry.id) === 'pa' ? AMBER : CYAN })), t);
          }
        }
        devices(v, raster, { color: (id) => (playback.has(id) ? CYAN : MUTED), labels: false });
        return raster;
      },
    }));
    frames.push(figure(`${name}: SOUND FRONTS`, v, panels, null, 'AMBER: THE PA. CYAN: PHONES. A FRONT FADES OUT WHERE ITS LEVEL REACHES 60 DB.'));
  }
  return encodeGif(frames, Math.round(stepS * 400), 250);
}

// ---- the countryside: the relay field over 1.5 km, heard by every microphone --------------------

/** When the program reaches a listener, seconds after the DJ plays it. */
const NOW: Stops = [[0, GREEN], [0.3, [150, 230, 170]], [0.6, CYAN], [1, BLUE], [1.5, VIOLET], [3, RED], [4.5, [110, 30, 40]]];
/** A listener hears the party where the loudest arrival reaches this, dB (a rural night is about 38). */
const AUDIBLE_DB = 45;
/** Colours of what a microphone measured: one arrival, an echo within 20 dB, a strong echo within 10 dB, nothing. */
const HEARD_COLORS = { clean: GREEN, echo: YELLOW, strong: RED, none: MUTED } as const;
type Heard = keyof typeof HEARD_COLORS;

const heardOf = (echoDb: number | undefined): Heard =>
  echoDb === undefined ? 'none' : echoDb >= -10 ? 'strong' : echoDb >= -20 ? 'echo' : 'clean';

/** The local now (s), the echo (dB), and the level (dB) on an nx × ny grid; NaN where nothing is audible. */
/**
 * Where a strong pre-echo is heard, what comes first: 0 the PA before a louder speaker's copy (a speaker
 * heard upstream of itself, over the PA), 1 a speaker before the PA, still the louder sound (a speaker
 * ahead of its front), 2 a speaker before a louder speaker.
 */
function preEchoKind(arrivals: ReturnType<typeof arrivalsAt>, paId: string): number {
  let loudest = arrivals[0]!;
  for (const arrival of arrivals) if (arrival.levelDb > loudest.levelDb) loudest = arrival;
  let early = loudest;
  for (const arrival of arrivals) {
    if (loudest.timeS - arrival.timeS > 0.02 && arrival.levelDb >= loudest.levelDb - 10 && (early === loudest || arrival.levelDb > early.levelDb)) early = arrival;
  }
  return early.deviceId === paId ? 0 : loudest.deviceId === paId ? 1 : 2;
}

function countryGrids(scene: Scene, playback: ReadonlyMap<string, Playback>, nx: number, ny: number): { now: Grid; echo: Grid; pre: Grid; preKind: Grid; level: Grid } {
  const { bounds } = scene.terrain;
  const pa = scene.devices.find((device) => device.kind === 'pa')!;
  const now = new Float64Array(nx * ny).fill(NaN);
  const echo = new Float64Array(nx * ny).fill(NaN);
  const pre = new Float64Array(nx * ny).fill(NaN);
  const preKind = new Float64Array(nx * ny).fill(NaN);
  const level = new Float64Array(nx * ny).fill(NaN);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const point = onGround(scene.terrain, bounds.minX + ((i + 0.5) / nx) * (bounds.maxX - bounds.minX), bounds.minY + ((j + 0.5) / ny) * (bounds.maxY - bounds.minY), LISTENER_HEIGHT_M);
      const arrivals = arrivalsAt(scene, playback, point);
      const metrics = metricsFor(arrivals);
      if (!(metrics.levelDb >= AUDIBLE_DB)) continue;
      const k = j * nx + i;
      level[k] = metrics.levelDb;
      echo[k] = Number.isFinite(metrics.echoDb) ? metrics.echoDb : NO_ECHO_DB;
      pre[k] = Number.isFinite(metrics.preEchoDb) ? metrics.preEchoDb : NO_ECHO_DB;
      if (metrics.preEchoDb >= -10) preKind[k] = preEchoKind(arrivals, pa.id);
      now[k] = localNow(arrivals, pa.id, playback.get(pa.id)?.timingErrorS ?? 0)?.nowS ?? NaN;
    }
  }
  return { now: { nx, ny, values: now }, echo: { nx, ny, values: echo }, pre: { nx, ny, values: pre }, preKind: { nx, ny, values: preKind }, level: { nx, ny, values: level } };
}

/** Faint rings every `stepM` around the PA, labelled in km. */
function distanceRings(v: View, raster: Raster, stepM: number, maxM: number): void {
  const pa = v.scene.devices.find((device) => device.kind === 'pa')!;
  for (let radius = stepM; radius <= maxM; radius += stepM) {
    raster.ring(v.toX(pa.x), v.toY(pa.y), radius / v.metresPerPixel, WHITE, 0.18, 1);
    raster.text(v.toX(pa.x) + 3, v.toY(pa.y) - radius / v.metresPerPixel - 9, `${radius / 1000} KM`, MUTED);
  }
}

/** Speakers by planner state; a white ring marks one lowered in some band. */
function statePanel(p: CountrysidePlan, lowered: ReadonlySet<string>) {
  return (v: View) => {
    const raster = terrain(v);
    structures(v, raster);
    distanceRings(v, raster, 500, COUNTRYSIDE_RANGE_M);
    devices(v, raster, { color: (id) => STATE_COLORS[p.states.get(id) ?? 'unmeasured'] ?? MUTED, labels: false, radius: 2 });
    for (const id of lowered) {
      const device = p.scene.devices.find((entry) => entry.id === id)!;
      raster.ring(v.toX(device.x), v.toY(device.y), 4, WHITE, 0.8, 1);
    }
    scaleBar(v, raster, 500);
    return raster;
  };
}

/** The local now from above, with a contour every 250 ms. */
function nowPanel(p: CountrysidePlan, now: Grid) {
  return (v: View) => {
    const raster = terrain(v);
    overlay(v, raster, now, (value) => [ramp(NOW, value), 0.7]);
    const { bounds } = v.scene.terrain;
    const at = (i: number, j: number) => sample(v.scene, now, bounds.minX + ((i + 0.5) / v.width) * (bounds.maxX - bounds.minX), bounds.maxY - ((j + 0.5) / v.height) * (bounds.maxY - bounds.minY));
    for (let j = 0; j < v.height - 1; j++) {
      for (let i = 0; i < v.width - 1; i++) {
        const here = at(i, j);
        if (Number.isNaN(here)) continue;
        const step = Math.floor(here / 0.25);
        const right = at(i + 1, j);
        const below = at(i, j + 1);
        if ((!Number.isNaN(right) && Math.floor(right / 0.25) !== step) || (!Number.isNaN(below) && Math.floor(below / 0.25) !== step)) raster.blend(i, j, INK, 0.55);
      }
    }
    structures(v, raster);
    devices(v, raster, { color: (id) => STATE_COLORS[p.states.get(id) ?? 'unmeasured'] ?? MUTED, labels: false, radius: 1.5 });
    scaleBar(v, raster, 500);
    return raster;
  };
}

/** A wireframe of the local now (s, clamped to `maxS`) seen obliquely from the south, coloured by it. */
function reliefPanel(field: Grid, maxS: number) {
  return (v: View) => {
    const raster = new Raster(v.width, v.height, [18, 17, 26]);
    const { nx, ny } = field;
    const scale = (v.width * 0.9) / Math.max(nx, ny * 0.9);
    const lift = (v.height * 0.42) / maxS;
    const project = (i: number, j: number, z: number) => [
      v.width / 2 + (i - nx / 2) * scale * 0.95 - (j - ny / 2) * scale * 0.2,
      v.height * 0.8 - (j - ny / 2) * scale * 0.55 - z * lift,
    ] as const;
    const at = (i: number, j: number) => {
      const value = field.values[j * nx + i]!;
      return Number.isNaN(value) ? NaN : Math.min(maxS, value);
    };
    for (let j = ny - 1; j >= 0; j--) {
      for (let i = 0; i < nx; i++) {
        const z = at(i, j);
        if (Number.isNaN(z)) continue;
        const [x0, y0] = project(i, j, z);
        for (const [di, dj] of [[1, 0], [0, 1]] as const) {
          if (i + di >= nx || j + dj >= ny) continue;
          const z1 = at(i + di, j + dj);
          if (Number.isNaN(z1)) continue;
          const [x1, y1] = project(i + di, j + dj, z1);
          raster.line(x0, y0, x1, y1, ramp(NOW, (z + z1) / 2), 0.85);
        }
      }
    }
    raster.text(8, v.height - 14, `HEIGHT: 0-${maxS} S AFTER THE DJ. SOUTH IN FRONT.`, MUTED);
    return raster;
  };
}

/** Every microphone by what it measured (dots), with a white ring where the model predicts another class. */
function microphonePanel(p: CountrysidePlan, listens: ReadonlyMap<string, ListenCapture>) {
  return (v: View) => {
    const raster = terrain(v);
    structures(v, raster);
    distanceRings(v, raster, 500, COUNTRYSIDE_RANGE_M);
    devices(v, raster, { color: (id) => HEARD_COLORS[heardOf(listens.get(id)?.measured?.echoDb)], labels: false, radius: 2 });
    for (const [id, listen] of listens) {
      if (!listen.measured || !listen.predicted) continue;
      const measured = heardOf(listen.measured.echoDb) === 'strong';
      const predicted = heardOf(listen.predicted.echoDb) === 'strong';
      if (measured === predicted) continue;
      const device = p.scene.devices.find((entry) => entry.id === id)!;
      raster.ring(v.toX(device.x), v.toY(device.y), 4.5, WHITE, 0.85, 1);
    }
    scaleBar(v, raster, 500);
    return raster;
  };
}

function heardLegend(counts: ReadonlyMap<Heard, number>) {
  return (raster: Raster, x: number, y: number) => {
    let cursor = x;
    const labels: Record<Heard, string> = { clean: 'ONE ARRIVAL', echo: 'ECHO WITHIN 20 DB', strong: 'STRONG ECHO', none: 'NOTHING HEARD' };
    for (const heard of ['clean', 'echo', 'strong', 'none'] as const) {
      const text = `${labels[heard]} ${counts.get(heard) ?? 0}`;
      raster.disc(cursor + 5, y + 6, 5, HEARD_COLORS[heard]);
      raster.text(cursor + 14, y + 3, text, WHITE);
      cursor += 28 + textWidth(text);
    }
  };
}

/** One copy of the program at a grid cell: when it arrives after the DJ plays, and its weight there. */
interface FrontEntry {
  timeS: number;
  weight: number;
  color: Rgb;
}

/**
 * Sound fronts over the party for several plans, from the DJ's beat until the last copy that matters has
 * passed: at every cell, each speaker's first arrival and its echoes (reflections) within 20 dB of the
 * loudest there, while anything is heard above AUDIBLE_DB (1 kHz, with planned delays and band gains),
 * glowing as they pass: amber the PA, cyan the other speakers, red an echo. With microphone captures, each
 * phone pulses white when its microphone measures the first arrival and then shows what it measured.
 */
/**
 * Sound fronts over a party for several plans, from the DJ's beat until the last front that shows has
 * passed: at every cell, each speaker's first arrival and its echoes (reflections), at 1 kHz with planned
 * delays and band gains, glowing as they pass (amber the PA, cyan the other speakers, red an echo), each
 * as visible as `frontWeight` says: by its own level, so a front reaches as far as its speaker's power,
 * volume and plan carry it, and against the loudest arrival there. With microphone captures, each phone
 * pulses white when its microphone measures the first arrival and then shows what it measured.
 */
function frontsGif(
  plans: readonly CountrysidePlan[],
  listens: ReadonlyArray<ReadonlyMap<string, ListenCapture> | undefined>,
  width: number,
  stepS: number,
  heading: string,
  rangeM: number,
): { bytes: Uint8Array; durationS: number } {
  const { scene } = plans[0]!;
  const v = view(scene, width);
  const [nx, ny] = [Math.round(width / 2), Math.round(v.height / 2)];
  const { bounds } = scene.terrain;
  const every = new Map(scene.devices.filter((device) => device.kind !== 'reference').map((device) => [device.id, { delayS: 0, gainDb: 0, timingErrorS: 0 }]));
  const base: Array<Array<{ id: string; timeS: number; levelDb: number; echo: boolean }>> = [];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const point = onGround(scene.terrain, bounds.minX + ((i + 0.5) / nx) * (bounds.maxX - bounds.minX), bounds.minY + ((j + 0.5) / ny) * (bounds.maxY - bounds.minY), LISTENER_HEIGHT_M);
      const first = new Map<string, { id: string; timeS: number; levelDb: number; echo: boolean }>();
      const echoes: Array<{ id: string; timeS: number; levelDb: number; echo: boolean }> = [];
      for (const arrival of arrivalsAt(scene, every, point, undefined, { reflections: true })) {
        if (arrival.kind === 'reflection') {
          echoes.push({ id: arrival.deviceId, timeS: arrival.timeS, levelDb: arrival.levelDb, echo: true });
          continue;
        }
        if (!isPrimary(arrival.kind as Path['kind'])) continue;
        const current = first.get(arrival.deviceId);
        if (!current || arrival.timeS < current.timeS) first.set(arrival.deviceId, { id: arrival.deviceId, timeS: arrival.timeS, levelDb: Math.max(arrival.levelDb, current?.levelDb ?? -Infinity), echo: false });
      }
      base.push([...first.values(), ...echoes]);
    }
  }
  let lastS = 0;
  // On the grid: the PA's front (shaped by the terrain) and every echo; the speakers' own fronts are
  // drawn as rings (speakerRings).
  const cells = plans.map((p) => base.map((entries): FrontEntry[] => {
    const heard = entries.flatMap((entry) => {
      const play = p.playback.get(entry.id);
      const gain = play ? playbackGainDb(play, PROGRAM_FREQUENCY_HZ) : null;
      return play && gain !== null ? [{ ...entry, timeS: entry.timeS + play.delayS + play.timingErrorS, levelDb: entry.levelDb + gain }] : [];
    });
    const loudest = Math.max(-Infinity, ...heard.map((entry) => entry.levelDb));
    return heard.flatMap((entry) => {
      if (!entry.echo && entry.id !== 'pa') {
        if (frontWeight(entry.levelDb, loudest) >= 0.02) lastS = Math.max(lastS, entry.timeS);
        return [];
      }
      const weight = frontWeight(entry.levelDb, loudest);
      if (weight < 0.02) return [];
      lastS = Math.max(lastS, entry.timeS);
      return [{ timeS: entry.timeS, weight, color: entry.echo ? RED : AMBER }];
    });
  }));
  // Until the last front that shows has passed, and its glow has faded; a front at least a cell wide.
  const durationS = Math.ceil((lastS + 0.3) / stepS) * stepS;
  const trailS = Math.max(FRONT_TRAIL_S, (0.9 * (bounds.maxX - bounds.minX)) / nx / 343);
  const backgrounds = plans.map(() => {
    const raster = terrain(v);
    structures(v, raster);
    distanceRings(v, raster, 500, rangeM);
    return raster;
  });
  const phones = scene.devices.filter((device) => device.kind === 'phone' || device.kind === 'reference');
  const reaches = plans.map((p) => frontReaches(scene, p.playback));
  const frames: Raster[] = [];
  for (let t = 0; t <= durationS + 1e-9; t += stepS) {
    frames.push(figure(heading, v, plans.map((p, m) => ({
      title: `${p.label.toUpperCase()}  T = ${t.toFixed(2)} S`,
      draw: () => {
        const raster = backgrounds[m]!.clone();
        for (let j = 0; j < v.height; j++) {
          for (let i = 0; i < v.width; i++) {
            glow(raster, i, j, cells[m]![Math.min(ny - 1, Math.floor(((v.height - 1 - j) / v.height) * ny)) * nx + Math.min(nx - 1, Math.floor((i / v.width) * nx))]!, t, trailS);
          }
        }
        speakerRings(v, raster, p.playback, reaches[m]!, t);
        const heard = listens[m];
        devices(v, raster, {
          labels: false, radius: 1.5,
          color: (id) => {
            if (!heard) return p.playback.has(id) ? CYAN : MUTED;
            const listen = heard.get(id);
            return listen?.measured && t >= listen.measured.firstS ? HEARD_COLORS[heardOf(listen.measured.echoDb)] : MUTED;
          },
        });
        if (heard) {
          for (const device of phones) {
            const at = heard.get(device.id)?.measured?.firstS;
            if (at !== undefined && t >= at && t - at < 2 * stepS) raster.ring(v.toX(device.x), v.toY(device.y), 4, WHITE, 0.9, 1);
          }
        }
        return raster;
      },
    })), null, heardFooter(listens.some(Boolean))));
  }
  return { bytes: encodeGif(frames, Math.round(stepS * 200), 300), durationS };
}

const heardFooter = (microphones: boolean) => microphones
  ? 'AMBER: THE PA. CYAN: SPEAKERS. RED: ECHOES. PHONES: WHITE AS THEIR MICROPHONE HEARS THE FIRST ARRIVAL, THEN GREEN, YELLOW OR RED BY THE ECHO IT MEASURED.'
  : 'AMBER: THE PA. CYAN: SPEAKERS, EACH FRONT FADING OUT AT ITS REACH (60 DB). RED: ECHOES.';

/** Every microphone listens to a plan (phones, those on guests' loudspeakers included, and the floor reference). */
export function listenEverywhere(round: CountrysideRound, p: CountrysidePlan): Map<string, ListenCapture> {
  const { scene, capture } = round;
  if (!capture) return new Map();
  const { gps } = coarseLocation(scene, scene.devices);
  return new Map(scene.devices.flatMap((device, index) => device.kind === 'pa' ? [] : [[device.id, capture.listen(device, p.playback, gps[index]!)] as const]));
}

function countrysideMaps(program?: Program): MapImage[] {
  const round = countrysideRound(program);
  const { scene } = round;
  const plans = COUNTRYSIDE_PLANNERS.map(([label, options]) => planCountryside(scene, round.report, label, options));
  const listens = plans.map((p) => (round.capture ? listenEverywhere(round, p) : undefined));
  const v = view(scene, 330);
  const [nx, ny] = [120, 120];
  const grids = plans.map((p) => countryGrids(scene, p.playback, nx, ny));
  const phones = scene.devices.filter((device) => device.kind === 'phone');
  const loweredOf = (p: CountrysidePlan) => new Set(phones.filter((device) => {
    const gains = p.plan.gains.get(device.id);
    const bands = capabilitiesOf(device, 0).bands;
    return gains !== undefined && gains.some((gain, band) => (gain === null ? bands[band] : gain < 0));
  }).map((device) => device.id));
  // The party ground: cells within 150 m of a phone.
  const { bounds } = scene.terrain;
  const ground = (field: Grid) => ({ ...field, values: field.values.map((value, k) => {
    const x = bounds.minX + ((k % nx) + 0.5) / nx * (bounds.maxX - bounds.minX);
    const y = bounds.minY + (Math.floor(k / nx) + 0.5) / ny * (bounds.maxY - bounds.minY);
    return phones.some((device) => Math.hypot(device.x - x, device.y - y) <= PARTY_GROUND_M) ? value : NaN;
  }) });
  const counts = (p: CountrysidePlan) => {
    const tally = new Map<string, number>();
    for (const phone of phones) tally.set(p.states.get(phone.id) ?? 'unmeasured', (tally.get(p.states.get(phone.id) ?? 'unmeasured') ?? 0) + 1);
    return tally;
  };
  const describe = (p: CountrysidePlan) => {
    const tally = counts(p);
    return ['late', 'wavefront', 'aligned', 'relay', 'excluded', 'incoherent', 'infeasible', 'unmeasured'].filter((state) => tally.get(state)).map((state) => `${tally.get(state)} ${state}`).join(', ');
  };
  const farNow = (grid: Grid) => {
    const values = Array.from(ground(grid).values).filter((value, k) => !Number.isNaN(value) && Math.hypot(bounds.minX + ((k % nx) + 0.5) / nx * (bounds.maxX - bounds.minX), bounds.minY + (Math.floor(k / nx) + 0.5) / ny * (bounds.maxY - bounds.minY)) >= FAR_M).sort((a, b) => a - b);
    return `${quantile(values, 0.1).toFixed(2)}–${quantile(values, 0.9).toFixed(2)} s`;
  };
  const strong = (grid: Grid) => pct(share(ground(grid), (value) => value >= -10));
  /** Of the party ground's strong pre-echoes, the share of one kind (`preEchoKind`). */
  const kindShare = (grid: Grid, kind: number) => pct(share(ground(grid), (value) => value === kind));
  const [before, relay] = plans as [CountrysidePlan, CountrysidePlan];
  const [beforeGrid, relayGrid] = grids as [ReturnType<typeof countryGrids>, ReturnType<typeof countryGrids>];
  const nowBar = colorBar(NOW, 0, 4.5, [0, 0.6, 1, 1.5, 3, 4.5], 'S', 'WHEN THE PROGRAM REACHES A LISTENER');
  const calibration = round.program
    ? `every microphone timing the PA from its own rendered capture of ${round.program} (the oracle for phone pairs and guests' loudspeakers)`
    : 'oracle calibration per band';
  const fronts = frontsGif(plans, listens, 300, 0.08, `COUNTRYSIDE: SOUND FRONTS OVER ${COUNTRYSIDE_RANGE_M / 1000} KM`, COUNTRYSIDE_RANGE_M);
  const images: MapImage[] = [
    {
      file: 'countryside-now.png', title: 'Countryside: the relay field, from above',
      caption: `The ${scene.devices.length}-device countryside, ${COUNTRYSIDE_RANGE_M / 1000} km around a centre stage (${COUNTRYSIDE_SPEAKERS} phones on guests' loudspeakers; ${calibration}; \`${scene.network.mode}\` over \`${scene.network.transport}\`): when the program reaches each listener, seconds after the DJ plays it (the energy-weighted first arrival, P2P §56.2), with a contour every 250 ms, where anything is heard above ${AUDIBLE_DB} dB. Left, the PA's wavefront followed to the end of the 3 s budget (${describe(before)}): the delay grows with the distance, 4.4 s at the edge. Right, the relay field (P2P §57: ${describe(relay)}): the DJ set's short look-ahead (${Math.round((relay.plan.delays.get('pa') ?? 0) * 1000)} ms, PROTOCOL §10.7) at the DJ, the PA's cone out to the plateau, then relay zones on the PA's shifted cone, at most 1.5 s, so beyond ${FAR_M / 1000} km listeners hear the program ${farNow(relayGrid.now)} after the DJ (10th–90th percentile over the party ground; ${farNow(beforeGrid.now)} before).`,
      bytes: encodePng(figure('COUNTRYSIDE: WHEN THE PROGRAM REACHES A LISTENER', v, plans.map((p, m) => ({ title: p.label.toUpperCase(), draw: nowPanel(p, grids[m]!.now) })), nowBar, 'ENERGY-WEIGHTED FIRST ARRIVALS AT 1 KHZ. DOTS: PLANNER STATE.')),
    },
    {
      file: 'countryside-relief.png', title: 'Countryside: the waving delay',
      caption: `The same local now as a surface, 0–2 s high, seen from the south with the stage in the middle. Following the PA's wavefront it is a cone rising from the stage to 2 s and more (clipped: the PA's sound needs up to 4.4 s to reach the edge), with nothing heard where the few far speakers do not play. With the relay field it rises on the PA's cone near the stage, then waves around the plateau: each relay zone rises on its own shifted cone away from its loudest speakers and meets the next at a crest (P2P §57).`,
      bytes: encodePng(figure('COUNTRYSIDE: THE WAVING DELAY', v, plans.map((p, m) => ({ title: p.label.toUpperCase(), draw: reliefPanel(grids[m]!.now, 2) })), colorBar(NOW, 0, 2, [0, 0.6, 1, 1.5, 2], 'S', 'WHEN THE PROGRAM REACHES A LISTENER'), 'THE WHOLE PARTY, SEEN FROM THE SOUTH.')),
    },
    {
      file: 'countryside-states.png', title: 'Countryside: who plays',
      caption: `Every phone by planner state (a white ring: lowered in some band by equalization, lowering, or the relay guard). Before: ${describe(before)}; ${loweredOf(before).size} lowered. With the relay field: ${describe(relay)}; ${loweredOf(relay).size} lowered, in the bands where the PA still carries or where a neighbour conflicts. Guests' loudspeakers are the small squares beside their phones. Rings every 500 m from the PA.`,
      bytes: encodePng(figure('COUNTRYSIDE: WHO PLAYS', v, plans.map((p) => ({ title: p.label.toUpperCase(), draw: statePanel(p, loweredOf(p)) })), stateLegend(['wavefront', 'aligned', 'relay', 'late', 'excluded', 'incoherent', 'infeasible', 'unmeasured'], counts(relay)), 'LEGEND COUNTS: THE RELAY FIELD.')),
    },
    {
      file: 'countryside-echo.png', title: 'Countryside: echoes',
      caption: `Echo risk (a copy more than 50 ms after the first, within 20 dB; red within 10 dB) where anything is heard above ${AUDIBLE_DB} dB. On the party ground (within ${PARTY_GROUND_M} m of a phone) strong echoes cover ${strong(beforeGrid.echo)} following the PA's wavefront and ${strong(relayGrid.echo)} with the relay field (of them, strong pre-echoes ${strong(beforeGrid.pre)} and ${strong(relayGrid.pre)}: see the next map). Following the wavefront, the few loud far speakers that play are in step downstream and late upstream of themselves, over most of the party; with the relay field far more speakers play, and between relay zones, or between groups that no microphone hears together, their copies arrive up to their distance over c apart. Timing cannot remove those: around any loop of speakers that hear each other the lateness is fixed by geometry (P2P §59.4). Level, dominance between zones, is the next step. The hamlets' facades add their own reflections.`,
      bytes: encodePng(figure('COUNTRYSIDE: ECHO RISK', v, plans.map((p, m) => ({
        title: p.label.toUpperCase(),
        draw: (w: View) => {
          const raster = terrain(w);
          overlay(w, raster, grids[m]!.echo, echoColor);
          structures(w, raster);
          devices(w, raster, { color: (id) => STATE_COLORS[p.states.get(id) ?? 'unmeasured'] ?? MUTED, labels: false, radius: 1.5 });
          scaleBar(w, raster, 500);
          return raster;
        },
      })), colorBar(ECHO, -20, 0, [-20, -10, 0], 'DB', 'LATE COPY AGAINST THE LOUDEST ARRIVAL'), 'AT 1 KHZ, WITH REFLECTIONS.')),
    },
    {
      file: 'countryside-preecho.png', title: 'Countryside: pre-echoes',
      caption: `Early copies: a copy within 20 dB of the loudest arrival that comes more than 20 ms before it (magenta within 10 dB), so the louder sound comes second and the earlier one is heard on its own (P2P §59), where anything is heard above ${AUDIBLE_DB} dB. On the party ground strong pre-echoes cover ${strong(beforeGrid.pre)} following the PA's wavefront and ${strong(relayGrid.pre)} with the relay field, from opposite sides of the same conserved lateness (P2P §59.4). Following the wavefront, ${kindShare(beforeGrid.preKind, 0)} of them are the PA heard first and a louder speaker's late copy second: a loud speaker heard upstream of itself, where it is in step only downstream. With the relay field, ${kindShare(relayGrid.preKind, 1)} are a speaker heard first and the PA, still the louder sound, second (speakers stopped at the 1.5 s ceiling or the 0.6 s plateau play before its front reaches them), and ${kindShare(relayGrid.preKind, 2)} one speaker before a louder one (neighbouring zones shifted by different amounts: where the PA turns faint the delay falls 0.9 s in a few hundred metres, faster than sound travels it).`,
      bytes: encodePng(figure('COUNTRYSIDE: PRE-ECHOES', v, plans.map((p, m) => ({
        title: p.label.toUpperCase(),
        draw: copiesPanel(p.states, grids[m]!.pre, preEchoColor, 500),
      })), colorBar(PRE_ECHO, -20, 0, [-20, -10, 0], 'DB', 'EARLY COPY AGAINST THE LOUDEST ARRIVAL'), 'AT 1 KHZ, WITH REFLECTIONS. DOTS: PLANNER STATE.')),
    },
  ];
  if (listens.every(Boolean)) {
    const tally = (heard: ReadonlyMap<string, ListenCapture>) => {
      const result = new Map<Heard, number>();
      for (const listen of heard.values()) result.set(heardOf(listen.measured?.echoDb), (result.get(heardOf(listen.measured?.echoDb)) ?? 0) + 1);
      return result;
    };
    const agreement = (heard: ReadonlyMap<string, ListenCapture>) => {
      const both = [...heard.values()].filter((listen) => listen.measured && listen.predicted);
      const same = both.filter((listen) => (heardOf(listen.measured!.echoDb) === 'strong') === (heardOf(listen.predicted!.echoDb) === 'strong')).length;
      const first = both.map((listen) => Math.abs(listen.measured!.firstS - listen.predicted!.firstS)).sort((a, b) => a - b);
      return `${same} of ${both.length} agree with the model on a strong echo, first arrivals within ${(quantile(first, 0.5) * 1000).toFixed(2)} ms (median; 95th percentile ${(quantile(first, 0.95) * 1000).toFixed(1)} ms)`;
    };
    images.push({
      file: 'countryside-microphones.png', title: 'Countryside: what every microphone heard',
      caption: `Every phone's microphone (${listens[1]!.size} of them, those playing through guests' loudspeakers included) records ${LISTEN_CHUNKS_S} s of ${round.program} as the plan plays, and correlates it with the program it knows (300 Hz–5 kHz, the \`projx-dsp\` matched filter): green one arrival, yellow an echo within 20 dB, red a strong echo within 10 dB (a copy over 50 ms after the first), grey nothing above the correlation's floor. A white ring: the model predicts the other answer there. Before: ${agreement(listens[0]!)}. With the relay field: ${agreement(listens[1]!)}. Peaks the program's own sidelobes explain are discounted (a classical excerpt's reach about −12 dB beyond 50 ms over 3 s), so an echo much weaker than that can be missed; where many relayed speakers arrive within 10 dB of each other, which one is "first" differs between the microphone and the model, hence the long tail of first-arrival differences.`,
      bytes: encodePng(figure('COUNTRYSIDE: WHAT EVERY MICROPHONE HEARD', v, plans.map((p, m) => ({ title: p.label.toUpperCase(), draw: microphonePanel(p, listens[m]!) })), heardLegend(tally(listens[1]!)), 'LEGEND COUNTS: THE RELAY FIELD. MEASURED BY CORRELATING THE PROGRAM AT EACH MICROPHONE.')),
    });
  }
  images.push({
    file: 'countryside-fronts.gif', title: `Countryside: sound fronts over ${COUNTRYSIDE_RANGE_M / 1000} km, until they fade`,
    caption: `From the DJ's beat until the last copy that still matters has passed (${fronts.durationS.toFixed(1)} s): the PA's front (amber) leaving the centre stage, every speaker's (cyan) starting at its planned delay and fading out at its reach in each direction (its power, volume, plan and aim), and their echoes off the hamlets and the farm (red), wherever each is within 20 dB of the loudest arrival and anything is heard above ${AUDIBLE_DB} dB. A front stops glowing where it is masked or too quiet to matter. Following the PA's wavefront, speakers start as its front reaches them and nothing plays past the budget; with the relay field the far party starts around 0.6 s, zone by zone, long before the PA's front (4.4 s to the edge) could get there.${listens.every(Boolean) ? ` Each phone flashes white when its own microphone's capture of ${round.program} measures the first arrival, then shows what it measured (green one arrival, yellow an echo, red a strong echo).` : ''}`,
    bytes: fronts.bytes,
  });
  return images;
}

// ---- the plain: level regulation over 500 speakers -----------------------------------------------

/** How far regulation took a speaker down (its volume, P2P §23), dB. */
const CUT: Stops = [[-24, RED], [-12, ORANGE], [-6, YELLOW], [0, GREEN]];
/** The spread of a listener's band levels over bands 1–5, dB (0: the program's own balance). */
const SPREAD_DB: Stops = [[0, GREEN], [10, YELLOW], [20, ORANGE], [30, RED]];

/** The mid-band level (bands 2–3) and the spread over bands 1–5 a listener hears, where the music is above 40 dB. */
function bandGrids(scene: Scene, playback: ReadonlyMap<string, Playback>, nx: number, ny: number): { mid: Grid; spread: Grid } {
  const { bounds } = scene.terrain;
  const mid = new Float64Array(nx * ny).fill(NaN);
  const spread = new Float64Array(nx * ny).fill(NaN);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const point = onGround(scene.terrain, bounds.minX + ((i + 0.5) / nx) * (bounds.maxX - bounds.minX), bounds.minY + ((j + 0.5) / ny) * (bounds.maxY - bounds.minY), LISTENER_HEIGHT_M);
      const bands = ORACLE_BAND_HZ.map((hz) => sumDb(arrivalsAt(scene, playback, point, hz, {}).map((arrival) => arrival.levelDb)));
      const level = sumDb([bands[2]!, bands[3]!]) - 10 * Math.log10(2);
      if (!(level >= 40)) continue;
      const heard = bands.slice(1).filter(Number.isFinite);
      mid[j * nx + i] = level;
      spread[j * nx + i] = Math.max(...heard) - Math.min(...heard);
    }
  }
  return { mid: { nx, ny, values: mid }, spread: { nx, ny, values: spread } };
}

/** A plan's volume per speaker (P2P §23: the mean of its active band gains), dB. */
function volumes(p: CountrysidePlan): Map<string, number> {
  const result = new Map<string, number>();
  for (const [id, gains] of p.plan.gains) {
    const device = p.scene.devices.find((entry) => entry.id === id)!;
    const bands = capabilitiesOf(device, 0).bands;
    const active = gains.filter((gain, band) => bands[band] && gain !== null) as number[];
    if (active.length) result.set(id, active.reduce((sum, gain) => sum + gain, 0) / active.length);
  }
  return result;
}

function plainMaps(): MapImage[] {
  const { scene, report } = plainRound();
  const plans = PLAIN_PLANNERS.map(([label, options]) => planCountryside(scene, report, label, options));
  const [none, regulated] = plans as [CountrysidePlan, CountrysidePlan];
  const v = view(scene, 330);
  const grids = plans.map((p) => bandGrids(scene, p.playback, 110, 110));
  const values = (field: Grid) => Array.from(field.values).filter((value) => !Number.isNaN(value)).sort((a, b) => a - b);
  const over = (field: Grid, level: number) => pct(share(field, (value) => value > level));
  const medianOf = (field: Grid) => quantile(values(field), 0.5).toFixed(1);
  const p90Of = (field: Grid) => quantile(values(field), 0.9).toFixed(1);
  const levelPanel = (p: CountrysidePlan, field: Grid) => (w: View) => {
    const raster = terrain(w);
    overlay(w, raster, field, (value) => [ramp(LEVEL, value), 0.6]);
    structures(w, raster);
    devices(w, raster, { color: (id) => (p.playback.has(id) ? CYAN : MUTED), labels: false, radius: 1.2 });
    distanceRings(w, raster, 500, PLAIN_RANGE_M);
    scaleBar(w, raster, 200);
    return raster;
  };
  const spreadPanel = (p: CountrysidePlan, field: Grid) => (w: View) => {
    const raster = terrain(w);
    overlay(w, raster, field, (value) => [ramp(SPREAD_DB, value), 0.6]);
    structures(w, raster);
    devices(w, raster, { color: (id) => (p.playback.has(id) ? CYAN : MUTED), labels: false, radius: 1.2 });
    scaleBar(w, raster, 200);
    return raster;
  };
  const [before, after] = [volumes(none), volumes(regulated)];
  const cuts = new Map([...after].map(([id, volume]) => [id, volume - (before.get(id) ?? volume)]));
  const cutBy = (from: number, to: number) => [...cuts.values()].filter((cut) => cut <= from && cut > to).length;
  // Playing speakers whose mids (bands 2–3) the relay guard or masking muted.
  const playingGains = [...regulated.plan.gains].filter(([id]) => regulated.playback.has(id) && scene.devices.find((device) => device.id === id)?.kind === 'phone');
  const midsMuted = playingGains.filter(([, gains]) => gains[2] === null && gains[3] === null).length;
  const volumePanel = (w: View) => {
    const raster = terrain(w);
    structures(w, raster);
    distanceRings(w, raster, 500, PLAIN_RANGE_M);
    for (const device of scene.devices) {
      if (device.kind !== 'phone') continue;
      const source = sourceOf(device);
      const cut = cuts.get(device.id);
      // Bigger for louder loudspeakers: 80 dB at 1 m (a quiet phone) to 124 dB (a PA top).
      const radius = 1.2 + 3 * Math.min(1, Math.max(0, (source.programLevelDb - 80) / 44));
      raster.disc(w.toX(source.x), w.toY(source.y), cut === undefined ? 1 : radius, cut === undefined ? MUTED : ramp(CUT, cut), cut === undefined ? 0.5 : 0.95);
    }
    devices({ ...w, scene: { ...scene, devices: scene.devices.filter((device) => device.kind === 'pa') } }, raster);
    scaleBar(w, raster, 200);
    return raster;
  };
  const fronts = frontsGif(plans, [undefined, undefined], 360, 0.06, `PLAIN: ${PLAIN_PHONES} SPEAKERS WITHIN ${PLAIN_RANGE_M / 1000} KM`, PLAIN_RANGE_M);
  const copies = copyGrids(scene, regulated.playback, 110, 110, 40);
  const strongOn = (field: Grid) => pct(share(partyGroundOf(scene, field), (value) => value >= -10));
  const party = regulated.plan.partyLevelDb;
  return [
    {
      file: 'plain-level.png', title: 'Plain: level, without and with level regulation',
      caption: `The ${scene.devices.length}-device plain (${PLAIN_PHONES} speakers within ${PLAIN_RANGE_M / 1000} km of the DJ set's ${scene.devices.find((device) => device.kind === 'pa')!.programLevelDb} dB monitors, ${scene.devices.filter((device) => device.external).length} of them on guests' loudspeakers at their owners' volumes; oracle calibration with band levels; the relay field): the mid-band level (300 Hz–2 kHz) a listener hears, where it is above 40 dB. Without level regulation ${over(grids[0]!.mid, 80)} of the heard plain is over 80 dB and the median is ${medianOf(grids[0]!.mid)} dB (90th percentile ${p90Of(grids[0]!.mid)}); with it (the party level ${party === null ? '—' : `${party.toFixed(1)} dB`} at each speaker's zone edge, PROTOCOL §9.4 step 10) ${over(grids[1]!.mid, 80)}, median ${medianOf(grids[1]!.mid)} dB (90th percentile ${p90Of(grids[1]!.mid)}). The loud islands around PA tops, boomboxes and columns shrink; quiet phones keep their level, so the plain does not get louder anywhere.`,
      bytes: encodePng(figure('PLAIN: MID-BAND LEVEL', v, plans.map((p, m) => ({ title: p.label.toUpperCase(), draw: levelPanel(p, grids[m]!.mid) })), colorBar(LEVEL, 50, 115, [50, 80, 100, 115], 'DB SPL', '300 HZ - 2 KHZ'), 'CYAN: PLAYING SPEAKERS. RINGS EVERY 500 M.')),
    },
    {
      file: 'plain-bands.png', title: 'Plain: the six bands, without and with level regulation',
      caption: `The spread of the band levels a listener hears over §9 bands 1–5 (120 Hz–16 kHz; 0 dB is the program's own balance; phones play nothing in band 0), where the music is above 40 dB. Regulation is a six-band EQ: a band that sticks out over the party level comes down most (a subwoofer's bass, a PA top's mids), tied to its neighbours (P2P §20), so the median spread goes from ${medianOf(grids[0]!.spread)} to ${medianOf(grids[1]!.spread)} dB and the 90th percentile from ${p90Of(grids[0]!.spread)} to ${p90Of(grids[1]!.spread)} dB. Cuts only: a band a speaker cannot play (a phone's bass) stays missing.`,
      bytes: encodePng(figure('PLAIN: SPREAD OF THE SIX BANDS', v, plans.map((p, m) => ({ title: p.label.toUpperCase(), draw: spreadPanel(p, grids[m]!.spread) })), colorBar(SPREAD_DB, 0, 30, [0, 10, 20, 30], 'DB', 'LOUDEST BAND MINUS QUIETEST, 120 HZ - 16 KHZ'), 'WHERE THE MUSIC IS ABOVE 40 DB.')),
    },
    {
      file: 'plain-echo.png', title: 'Plain: echoes and pre-echoes',
      caption: `With level regulation, at 1 kHz with reflections, where the music is above 40 dB: late copies (left: more than 50 ms after the first, within 20 dB of the loudest arrival; red within 10 dB) and early ones (right: within 20 dB of the loudest and more than 20 ms before it, so the louder sound comes second, P2P §59; magenta within 10 dB). On the party ground strong echoes cover ${strongOn(copies.echo)} and strong pre-echoes ${strongOn(copies.pre)}. Relay zones are anchored one by one on the PA's cone shifted to the plateau, and speakers where the DJ set still carries stop at the 1.5 s ceiling: neighbours a few hundred metres apart can play further apart than sound travels between them, and the earlier one's copy then reaches the later one's listeners first.`,
      bytes: encodePng(figure('PLAIN: ECHOES AND PRE-ECHOES', v, [
        { title: `LATE COPIES (STRONG: ${strongOn(copies.echo)})`, draw: copiesPanel(regulated.states, copies.echo, echoColor, 200) },
        { title: `EARLY COPIES (STRONG: ${strongOn(copies.pre)})`, draw: copiesPanel(regulated.states, copies.pre, preEchoColor, 200) },
      ], copiesLegend(v.width), 'LEVEL REGULATION ON. AT 1 KHZ, WITH REFLECTIONS. DOTS: PLANNER STATE.')),
    },
    {
      file: 'plain-volume.png', title: 'Plain: who regulation turned down',
      caption: `Every playing speaker at its loudspeaker, coloured by how far level regulation took its volume down (P2P §23: the mean of its band gains, against the same plan without regulation), and drawn bigger the louder it is at 1 m at its owner's volume (a phone at 80 dB to a PA top at 124). ${cutBy(0, -1)} speakers moved less than 1 dB, ${cutBy(-1, -6)} 1–6 dB, ${cutBy(-6, -12)} 6–12 dB and ${cutBy(-12, -25)} more than 12 dB; grey dots are silent (late near the stage, excluded). The loud ones come down most, and so do speakers where the PA already carries the party level: per band, so a phone near the stage keeps the treble the PA lost to the air.`,
      bytes: encodePng(figure('PLAIN: WHO REGULATION TURNED DOWN', view(scene, 480), [{ title: 'EACH PLAYING SPEAKER, BY ITS VOLUME CUT', draw: volumePanel }], colorBar(CUT, -24, 0, [-24, -12, -6, 0], 'DB', 'VOLUME CUT'), 'DOT SIZE: THE LOUDSPEAKER\'S LEVEL AT 1 M (80-124 DB).')),
    },
    {
      file: 'plain-fronts.gif', title: 'Plain: sound fronts, without and with level regulation',
      caption: `From the DJ's beat until the last front that shows has passed (${fronts.durationS.toFixed(1)} s). Every speaker's front (cyan) is a ring around its loudspeaker from its planned delay, growing at the speed of sound and fading out at its reach in each direction: where its level, all its bands together at its owner's volume and under its plan's band gains, through its pattern that way, falls to 60 dB. A phone's front barely leaves it (about 10–20 m), a boombox's or a PA top's goes on for tens to hundreds of metres along its aim and much less behind it. The PA's front (amber, shaped by the ground) and the echoes off the farm (red) glow at 1 kHz where they are within 20 dB of the loudest arrival. With level regulation the loudest speakers' rings are smaller: they carry to their zone's edge at the party level, not across their neighbours'. The relay guard and masking muted the mids (bands 2–3) of ${midsMuted} of ${playingGains.length} playing speakers, where the DJ set or a louder neighbour already carries them; those fronts are their other bands.`,
      bytes: fronts.bytes,
    },
  ];
}

// ---- everything ----------------------------------------------------------------------------------

/** With `program`, the countryside's microphones capture it (calibration/capture.ts); otherwise its oracle stands. */
export function buildMaps(dsp: Dsp, program?: Program): MapImage[] {
  const hill = rendered(scaleClockSync(hillScene(), DEFAULT_CLOCK_SYNC_SCALE), dsp);
  const garden = rendered(scaleClockSync(gardenScene(), DEFAULT_CLOCK_SYNC_SCALE), dsp);
  const gardenDelaysOnly = planned(garden.scene, garden.report, 'ideal', 'tcp', { equalize: false, thinByLevel: false });
  const festivalScaled = scaleClockSync(festivalScene(), DEFAULT_CLOCK_SYNC_SCALE);
  const festival = planned(festivalScaled, oracleCalibration(festivalScaled), festivalScaled.network.mode, festivalScaled.network.transport);
  return [...hillMaps(hill), ...gardenMaps(garden, gardenDelaysOnly), ...festivalMaps(festival), ...countrysideMaps(program), ...plainMaps()];
}

/** docs/graph/README.md: every image with its caption. */
export function mapsIndex(images: readonly MapImage[], program?: string): string {
  return [
    '# Reference maps',
    '',
    `Generated by \`${MAPS_COMMAND}${program ? ' -- --music <file>' : ''}\` from the simulator's seeded scenes (hill, garden, festival, countryside, plain), calibrated and planned in process exactly as [\`simulator/RESULTS.md\`](../../simulator/RESULTS.md), with clock sync at ${DEFAULT_CLOCK_SYNC_SCALE} × each scene's residuals.${program ? ` The countryside's microphones captured a local track, ${program}: every phone timed the PA from its own recording and listened to the plans (RESULTS.md uses the oracle there).` : ''} Do not edit by hand. The acoustic model is first order (see [\`simulator/AGENTS.md\`](../../simulator/AGENTS.md)); the maps guide design, they do not certify a venue. Colours follow the simulator dashboard. North is up.`,
    '',
    ...images.flatMap((image) => [`## ${image.title}`, '', `![${image.title}](${image.file})`, '', image.caption, '']),
    'The GIFs slow time down: a frame every 20 ms of sound shown for 80 ms (hill), every 50 ms shown for 100 ms (festival), every 80 ms shown for 160 ms (countryside), and every 60 ms shown for 120 ms (plain). A speaker\'s front fades out at its reach in each direction, where its level through its pattern falls to 60 dB (free field: the terrain and buildings shape the PA\'s front and the echoes, drawn per cell).',
    '',
  ].join('\n');
}


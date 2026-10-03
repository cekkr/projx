// Program delivery (docs/PROTOCOL.md §10) on the festival: the delivery model's mechanics, and what
// Bluetooth and the transport change for 130 phones, planned by the helper's planner in process.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { oracleCalibration } from '../src/calibration/oracle.ts';
import { compareDelivery, distanceFromPa, planInProcess } from '../src/transport/compare.ts';
import { CONCEALED_FRAMES, DEFAULT_ADAPTIVE, freezeIntervals, playbackStats, simulateDelivery, type DeliveryRun } from '../src/transport/delivery.ts';
import { FESTIVAL_PHONES, festivalScene } from '../src/world/festival.ts';

const scene = festivalScene();
const phones = scene.devices.filter((device) => device.kind === 'phone').map((device) => device.id);
const pa = scene.devices.find((device) => device.kind === 'pa')!;

test('the festival has more than a hundred phones, out to beyond the 3 s budget', () => {
  assert.equal(FESTIVAL_PHONES, 130);
  assert.equal(phones.length, 130);
  const farthest = Math.max(...phones.map((id) => distanceFromPa(scene, id)));
  assert.ok(farthest > 343 * scene.network.maxDelayS, `${farthest} m`);
});

test('ideal delivery is instant and never freezes; runs are deterministic', () => {
  const ideal = simulateDelivery(scene, scene.network, { deviceIds: phones, mode: 'ideal' });
  assert.ok(ideal.devices.every((device) => device.boundS === scene.network.encodeS));
  const phone = scene.devices.find((device) => device.id === phones[0])!;
  assert.equal(playbackStats(ideal, scene.network, phone, 0.5, pa.outputLatencyS).freezes, 0);
  const a = simulateDelivery(scene, scene.network, { deviceIds: phones, mode: 'offload', transport: 'datagram' });
  const b = simulateDelivery(scene, scene.network, { deviceIds: phones, mode: 'offload', transport: 'datagram' });
  assert.deepEqual(a.devices, b.devices);
});

test('TCP holds every frame behind a late one; datagrams lose frames but hold nothing back', () => {
  const tcp = simulateDelivery(scene, scene.network, { deviceIds: phones, mode: 'internet', transport: 'tcp' });
  const datagram = simulateDelivery(scene, scene.network, { deviceIds: phones, mode: 'internet', transport: 'datagram' });
  let lost = 0;
  for (const id of phones) {
    const series = tcp.availability.get(id)!;
    for (let n = 1; n < series.length; n++) {
      // Arrival times (availability + capture start) never go backwards over TCP.
      assert.ok(series[n]! + n * tcp.frameS >= series[n - 1]! + (n - 1) * tcp.frameS - 1e-9);
    }
    lost += datagram.availability.get(id)!.filter((value) => value === Infinity).length;
  }
  assert.ok(lost > 0, 'the rush loses datagrams');
});

test('concealment hides two missing frames in a row; a third is a freeze', () => {
  const phone = scene.devices.find((device) => device.id === phones[0])!;
  const series = new Float64Array(20).fill(0.1);
  const run: DeliveryRun = {
    mode: 'internet', transport: 'datagram', frameS: 0.02, measureFrames: 0, playFrames: 20, devices: [],
    availability: new Map([[phone.id, series]]), cells: [], links: [], bluetoothSends: new Map(), bluetoothLoad: new Map(), meshKbps: null, computeMs: 0,
  };
  const delay = 1;
  series.fill(Infinity, 3, 3 + CONCEALED_FRAMES);
  assert.deepEqual(playbackStats(run, scene.network, phone, delay, pa.outputLatencyS).freezes, 0);
  series.fill(Infinity, 10, 13);
  const stats = playbackStats(run, scene.network, phone, delay, pa.outputLatencyS);
  assert.equal(stats.freezes, 1);
  assert.equal(stats.longestFreezeS, 0.06);
  assert.equal(stats.stalledFraction, 0.25);
});

test('freeze intervals are the freezes playbackStats counts, in seconds of play', () => {
  const phone = scene.devices.find((device) => device.id === phones[0])!;
  const series = new Float64Array(30).fill(0.1);
  const run: DeliveryRun = {
    mode: 'internet', transport: 'datagram', frameS: 0.02, measureFrames: 5, playFrames: 25, devices: [],
    availability: new Map([[phone.id, series]]), cells: [], links: [], bluetoothSends: new Map(), bluetoothLoad: new Map(), meshKbps: null, computeMs: 0,
  };
  series.fill(Infinity, 8, 10); // concealed
  series.fill(Infinity, 15, 19); // a freeze of four frames
  series.fill(Infinity, 27, 30); // a freeze running to the end of play
  assert.deepEqual(freezeIntervals(run, scene.network, phone, 1, pa.outputLatencyS), [[0.2, 0.28], [0.44, 0.5]]);
  const stats = playbackStats(run, scene.network, phone, 1, pa.outputLatencyS);
  assert.equal(stats.freezes, 2);
  assert.deepEqual(freezeIntervals({ ...run, mode: 'ideal' }, scene.network, phone, 1, pa.outputLatencyS), []);
});

test('Bluetooth offload takes phones off the cell; the laptop\'s seed brings the booth\'s program in sooner', () => {
  const internet = simulateDelivery(scene, scene.network, { deviceIds: phones, mode: 'internet' });
  const offload = simulateDelivery(scene, scene.network, { deviceIds: phones, mode: 'offload' });
  const subscribers = (run: DeliveryRun) => run.cells.reduce((total, cell) => total + cell.subscribers, 0);
  assert.ok(subscribers(offload) < 0.65 * subscribers(internet), `${subscribers(offload)} of ${subscribers(internet)}`);
  assert.ok(offload.devices.some((device) => device.route === 'relay'));
  // Near the booth, three eager Bluetooth hops beat a crowded cell.
  const booth = (run: DeliveryRun) => run.devices.filter((device) => device.hopsFromHost !== null && device.hopsFromHost <= 2)
    .map((device) => device.boundS ?? Infinity).sort((a, b) => a - b);
  const seeded = booth(simulateDelivery(scene, scene.network, { deviceIds: phones, mode: 'hybrid' }));
  const unseeded = booth(internet);
  assert.ok(seeded.length >= 5, `${seeded.length} phones within two hops of the laptop`);
  assert.ok(seeded[seeded.length >> 1]! < 0.6 * unseeded[unseeded.length >> 1]!, `${seeded} vs ${unseeded}`);
});

test('at the drop, datagrams over a Bluetooth offload mesh freeze a fraction of what TCP to every phone does', () => {
  const report = oracleCalibration(scene);
  const outcomes = compareDelivery(scene, report, phones, { modes: ['internet', 'hybrid', 'offload'], transports: ['tcp', 'datagram'] });
  const of = (mode: string, transport: string) => outcomes.find((outcome) => outcome.mode === mode && outcome.transport === transport)!;
  const worst = of('internet', 'tcp');
  const best = of('offload', 'datagram');
  assert.ok(best.frozenSecondsPerMinute < worst.frozenSecondsPerMinute / 5, `${best.frozenSecondsPerMinute} vs ${worst.frozenSecondsPerMinute} s/min`);
  assert.ok(best.phonesFreezing < worst.phonesFreezing, `${best.phonesFreezing} vs ${worst.phonesFreezing} phones`);
  // More phones keep up with the PA near the stage (fewer late); farther out every mode relays (P2P §57).
  assert.ok(best.playing > worst.playing && best.late < worst.late, `${best.playing} vs ${worst.playing} playing, ${best.late} vs ${worst.late} late`);
  for (const outcome of outcomes) {
    // The live zone: near the PA nothing plays; the budget caps every delay.
    assert.ok(outcome.late > 0 && outcome.nearestPlayingM! > 30, JSON.stringify(outcome));
    assert.ok(outcome.maxDelayMs! <= 3_000, JSON.stringify(outcome));
    assert.ok(outcome.playing >= 50, JSON.stringify(outcome));
  }
  // The Bluetooth seed lets phones nearer the booth keep up with the wavefront.
  assert.ok(of('hybrid', 'tcp').farthestLateM! < worst.farthestLateM!, `${of('hybrid', 'tcp').farthestLateM} vs ${worst.farthestLateM} m`);
});

test('Bluetooth air time costs time: a radio offered more than its capacity queues, then drops the excess', () => {
  const network = (capacityKbps: number) => ({ ...scene.network, measureS: 10, playS: 10, bluetooth: { ...scene.network.bluetooth, capacityKbps } });
  const run = (capacityKbps: number) => simulateDelivery(scene, network(capacityKbps), { deviceIds: phones, mode: 'offload', transport: 'datagram' });
  const roomy = run(100_000);
  const tight = run(300);
  // Offered load scales with the capacity it is measured against; nothing is overloaded with room to spare.
  assert.ok(Math.max(...roomy.bluetoothLoad.values()) < 0.05);
  const overloaded = [...tight.bluetoothLoad.values()].filter((load) => load > 1).length;
  assert.ok(overloaded >= 1, `${overloaded} overloaded`);
  // Phones fed over the mesh wait longer for the program and lose more of it.
  const relays = tight.devices.filter((device) => device.route === 'relay').map((device) => device.deviceId);
  const mean = (r: ReturnType<typeof run>, pick: (device: ReturnType<typeof run>['devices'][number]) => number) =>
    relays.reduce((total, id) => total + pick(r.devices.find((device) => device.deviceId === id)!), 0) / relays.length;
  assert.ok(mean(tight, (device) => device.lossFraction) > mean(roomy, (device) => device.lossFraction), 'more lost');
  const bound = (device: ReturnType<typeof run>['devices'][number]) => device.boundS ?? 3;
  assert.ok(mean(tight, bound) > mean(roomy, bound), 'later bounds');
  // A device's load is its node's.
  for (const device of tight.devices) assert.equal(device.bluetoothLoad, tight.bluetoothLoad.get(device.deviceId));
});

test('adaptive bitrate: a crowded cell carries more bits than 64 kbit/s and freezes far less than 128', () => {
  const report = oracleCalibration(scene);
  const outcome = (network: typeof scene.network) => {
    const { run, delays, status } = planInProcess({ ...scene, network }, report, phones, 'internet', 'datagram');
    const playing = status.speakers.filter((speaker) => phones.includes(speaker.peerId) && ['aligned', 'wavefront', 'relay'].includes(speaker.state) && delays.has(speaker.peerId));
    let frozen = 0;
    let kbps = 0;
    for (const { peerId } of playing) {
      const device = scene.devices.find((entry) => entry.id === peerId)!;
      frozen += playbackStats(run, network, device, delays.get(peerId)!, pa.outputLatencyS).frozenFraction * 60;
      kbps += run.devices.find((entry) => entry.deviceId === peerId)!.meanKbps;
    }
    return { run, frozen: frozen / playing.length, kbps: kbps / playing.length };
  };
  const fixed128 = outcome({ ...scene.network, adaptive: null });
  const fixed64 = outcome({ ...scene.network, bitrateKbps: 64, adaptive: null });
  const adaptive = outcome({ ...scene.network, adaptive: DEFAULT_ADAPTIVE });
  assert.equal(fixed128.kbps, 128);
  assert.ok(adaptive.frozen < fixed128.frozen / 3, `${adaptive.frozen} against ${fixed128.frozen} s/min`);
  assert.ok(adaptive.frozen < fixed64.frozen * 1.5, `${adaptive.frozen} against ${fixed64.frozen} s/min at 64`);
  assert.ok(adaptive.kbps > 70, `${adaptive.kbps} kbit/s`);
  // Every frame comes at a rung of the ladder, and phones do move between rungs.
  for (const device of adaptive.run.devices.filter((entry) => entry.cellId)) {
    assert.ok(DEFAULT_ADAPTIVE.ladderKbps.includes(device.kbps), JSON.stringify(device));
  }
  assert.ok(adaptive.run.devices.some((device) => device.rungSwitchesPerMinute > 0));
  assert.equal(adaptive.run.meshKbps, null);
});

test('adaptive bitrate on the mesh: one rung, the highest whose air time fits every radio', () => {
  const network = { ...scene.network, measureS: 10, playS: 10, adaptive: DEFAULT_ADAPTIVE };
  const run = simulateDelivery(scene, network, { deviceIds: phones, mode: 'offload', transport: 'datagram' });
  const top = simulateDelivery(scene, network, { deviceIds: phones, mode: 'offload', transport: 'datagram', meshKbps: 128 });
  assert.ok(run.meshKbps !== null && DEFAULT_ADAPTIVE.ladderKbps.includes(run.meshKbps));
  // Radios loaded past the target at the top rung bring the mesh down until they fit.
  const topLoad = Math.max(...top.bluetoothLoad.values());
  if (topLoad > DEFAULT_ADAPTIVE.meshLoad) assert.ok(run.meshKbps! < 128);
  assert.ok(Math.max(...run.bluetoothLoad.values()) <= DEFAULT_ADAPTIVE.meshLoad + 0.05, String(Math.max(...run.bluetoothLoad.values())));
  // A phone on the mesh never takes more than the mesh's rung over its cell.
  for (const device of run.devices.filter((entry) => entry.bluetoothNeighbours > 0)) assert.ok(device.kbps <= run.meshKbps!, JSON.stringify(device));
  // Ideal delivery has no rungs to choose.
  const ideal = simulateDelivery(scene, network, { deviceIds: phones, mode: 'ideal' });
  assert.ok(ideal.devices.every((device) => device.kbps === 128 && device.rungSwitchesPerMinute === 0));
});

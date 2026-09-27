// Program delivery (docs/PROTOCOL.md §10) on the festival: the delivery model's mechanics, and what
// Bluetooth and the transport change for 130 phones, planned by the helper's planner in process.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { oracleCalibration } from '../src/calibration/oracle.ts';
import { compareDelivery, distanceFromPa } from '../src/transport/compare.ts';
import { CONCEALED_FRAMES, freezeIntervals, playbackStats, simulateDelivery, type DeliveryRun } from '../src/transport/delivery.ts';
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
    availability: new Map([[phone.id, series]]), cells: [], links: [], computeMs: 0,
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
    availability: new Map([[phone.id, series]]), cells: [], links: [], computeMs: 0,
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

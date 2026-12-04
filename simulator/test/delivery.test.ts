// Program delivery (docs/PROTOCOL.md §10) on the festival: the delivery model's mechanics, and what
// Bluetooth and the transport change for 130 phones, planned by the helper's planner in process.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { oracleCalibration } from '../src/calibration/oracle.ts';
import { compareDelivery, distanceFromPa, planInProcess, summarizeDelivery } from '../src/transport/compare.ts';
import { CONCEALED_FRAMES, DEFAULT_ADAPTIVE, forwardMeshFrame, freezeIntervals, playbackStats, programRun, simulateDelivery, type DeliveryRun } from '../src/transport/delivery.ts';
import { interruptedLinks, snapshotLink } from '../src/transport/have-map.ts';
import { boothScene } from '../src/world/booth.ts';
import { mulberry32 } from '../src/world/random.ts';
import { FESTIVAL_PHONES, festivalScene } from '../src/world/festival.ts';

// The cell and the mesh alone, with the DJ set playing at once (§10.2's live zone): no booth link, no
// band-limited program, no look-ahead. What those add is tested at the end, on the festival as it is.
const festival = festivalScene();
const scene = { ...festival, paLookaheadS: 0, network: { ...festival.network, booth: null, bandLimited: null } };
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

test('only a phone assigned the lighter program takes its arrivals and route share', () => {
  const run = simulateDelivery(festival, { ...festival.network, measureS: 1, playS: 1 },
    { deviceIds: phones.slice(0, 2), mode: 'offload', transport: 'datagram' });
  const light = run.bandLimitedRun!;
  assert.ok(light);
  const [a, b] = run.devices;
  const first = a!.deviceId;
  const second = b!.deviceId;
  const fullEntry = a!;
  const lightEntry = light.devices[0]!;
  fullEntry.minDelayS = null;
  fullEntry.limitedMinDelayS = lightEntry.minDelayS;
  fullEntry.viaBluetooth = 0;
  b!.viaBluetooth = 0;
  lightEntry.viaBluetooth = 1;
  run.availability.get(first)!.fill(Infinity);
  light.availability.get(first)!.fill(0);
  run.availability.get(second)!.fill(0);
  const delays = new Map([[first, 1], [second, 1]]);
  const states = new Map([[first, 'aligned'], [second, 'aligned']]);
  const summary = summarizeDelivery(festival, run, delays, states, new Set([first]));
  assert.equal(summary.undelivered, 0);
  assert.equal(summary.viaBluetooth, 0.5);
  assert.equal(summary.frozenSecondsPerMinute, 0);
  assert.equal(summarizeDelivery(festival, run, delays, states, new Set()).frozenSecondsPerMinute, 30);
  assert.equal(programRun(run, false), run);
  assert.equal(programRun(run, true), light);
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

test('the booth link brings the DJ zone\'s program in within a tenth of a second, and keeps TCP in order (§10.7)', () => {
  const network = { ...scene.network, booth: festival.network.booth! };
  const run = simulateDelivery(scene, network, { deviceIds: phones, mode: 'internet', transport: 'tcp' });
  const baseline = simulateDelivery(scene, scene.network, { deviceIds: phones, mode: 'internet', transport: 'tcp' });
  const served = run.devices.filter((device) => device.viaBooth > 0.5);
  assert.ok(served.length >= 5 && served.length <= network.booth!.maxPhones, `${served.length} on the booth link`);
  for (const device of served) {
    assert.ok(distanceFromPa(scene, device.deviceId) <= network.booth!.rangeM + 5, device.deviceId);
    assert.ok(device.boundS! < 0.06, `${device.deviceId}: ${device.boundS} s`);
    const before = baseline.devices.find((entry) => entry.deviceId === device.deviceId)!;
    assert.ok(device.boundS! < (before.boundS ?? Infinity), device.deviceId);
  }
  // Phones out of its range are untouched.
  for (const device of run.devices.filter((entry) => distanceFromPa(scene, entry.deviceId) > network.booth!.rangeM + 5)) {
    assert.deepEqual(device.boundS, baseline.devices.find((entry) => entry.deviceId === device.deviceId)!.boundS);
  }
});

test('the band-limited program is offered where its lower bitrate makes a phone\'s bound earlier (§10.7)', () => {
  const network = { ...scene.network, bandLimited: festival.network.bandLimited!, bluetooth: { ...scene.network.bluetooth, capacityKbps: 300 } };
  const run = simulateDelivery(scene, network, { deviceIds: phones, mode: 'offload', transport: 'datagram' });
  const offered = run.devices.filter((device) => device.limitedMinDelayS !== null);
  assert.ok(offered.length >= 1, 'some phone offers it on a crowded mesh');
  for (const device of offered) {
    assert.ok(device.minDelayS === null || device.limitedMinDelayS! <= device.minDelayS - 0.01, JSON.stringify(device));
    // Its own bound comes with it (what the phone's Sound check shows on that program).
    assert.ok(device.limitedBoundS !== null && device.limitedBoundS < device.limitedMinDelayS! + 1e-9, JSON.stringify(device));
  }
  assert.ok(run.devices.every((device) => (device.limitedBoundS === null) === (device.limitedMinDelayS === null)));
  // Without one in the scene, nobody offers it.
  assert.ok(simulateDelivery(scene, scene.network, { deviceIds: phones, mode: 'offload', transport: 'datagram' }).devices.every((device) => device.limitedMinDelayS === null));
});

test('with the booth link and a look-ahead, the DJ set waits a little and the DJ zone plays (§10.7)', () => {
  const report = oracleCalibration(festival);
  const baseline = planInProcess(scene, report, phones, 'offload', 'datagram');
  const zone = planInProcess(festival, report, phones, 'offload', 'datagram');
  const hostDelay = zone.delays.get(pa.id)!;
  assert.equal(baseline.delays.get(pa.id), 0);
  assert.ok(hostDelay > 0 && hostDelay <= festival.paLookaheadS, `the DJ set waits ${hostDelay} s`);
  const playingWithin = (plan: typeof zone, metres: number) => plan.status.speakers.filter((speaker) =>
    phones.includes(speaker.peerId) && distanceFromPa(scene, speaker.peerId) <= metres && ['aligned', 'wavefront', 'relay'].includes(speaker.state)).length;
  const near = phones.filter((id) => distanceFromPa(scene, id) <= 50).length;
  assert.ok(playingWithin(baseline, 50) <= near / 3, `the dead zone without them: ${playingWithin(baseline, 50)} of ${near}`);
  assert.ok(playingWithin(zone, 50) >= (3 * near) / 4, `${playingWithin(zone, 50)} of ${near} playing within 50 m (${playingWithin(baseline, 50)} without)`);
  // Every speaker's delay stays after the DJ set's, and within the budget.
  for (const [id, delay] of zone.delays) if (id !== pa.id) assert.ok(delay >= hostDelay - 0.02 && delay <= 3, `${id}: ${delay}`);
});

test('have-maps suppress only known receipts, never a future or in-flight copy', () => {
  // Two receivers already on the cell. Phone 1 waits until 20 ms to forward to phone 2.
  const neighbours = [[], [2], [1]];
  const run = (arrival: number, inventory: number | null) => forwardMeshFrame(neighbours,
    new Float64Array([0, 0, arrival]), new Float64Array([128, 64, 128]), [0, 0.02, 1], inventory, () => 0.03);
  assert.equal(run(0.01, 0.005).sends[1], 0, 'receipt is known before transmission');
  assert.equal(run(0.01, 0.02).sends[1], 1, 'stale inventory cannot suppress it');
  assert.equal(run(0.04, 0).sends[1], 1, 'a future cell arrival cannot suppress it');
  assert.equal(run(0.01, null).sends[1], 1, 'paired baseline sends without an inventory');
  // Two simultaneous senders race: both must transmit before either copy reaches receiver 3.
  const race = forwardMeshFrame([[], [3], [3], []], new Float64Array([0, 0, 0, Infinity]),
    new Float64Array([128, 64, 64, 0]), [0, 0, 0, 0], 0, () => 0.01);
  assert.equal(race.sends[1]! + race.sends[2]!, 2);
  assert.equal(race.time[3], 0.01);
});

test('periodic inventory uses only fresh snapshots delivered after sampling the receipt', () => {
  const intervalS = 0.25;
  const phaseS = mulberry32(7)() * intervalS;
  const link = snapshotLink({ intervalS, lossFraction: 0 }, 7, 1);
  const transitS = 0.02;
  const deliveredS = phaseS + transitS;
  assert.equal(link.attempts, 4);
  assert.equal(link.knows(phaseS, deliveredS, transitS, 1), true);
  assert.equal(link.knows(phaseS, deliveredS + 0.001, transitS, 1), true);
  assert.equal(link.knows(phaseS, deliveredS - 0.001, transitS, 1), false);
  assert.equal(link.knows(phaseS + 0.001, deliveredS + 0.001, transitS, 1), false);
  assert.equal(link.knows(phaseS, deliveredS + 0.101, transitS, 1), false);
  assert.equal(link.knows(phaseS, deliveredS + 0.1, transitS, 1), true);
  assert.equal(link.knows(phaseS, deliveredS + 0.001, transitS, 0), false);
  const lost = snapshotLink({ intervalS, lossFraction: 1 }, 7, 1);
  assert.equal(lost.attempts, 4);
  assert.equal(lost.knows(phaseS, deliveredS + 0.001, transitS, 1), false);
});

test('mesh forwarding preserves frame causality, source bitrate, and alternate routes after a drop', () => {
  const neighbours = [[1, 2], [0, 3], [0, 3], [1, 2], []];
  const input = new Float64Array([0.02, Infinity, Infinity, Infinity, Infinity]);
  const result = forwardMeshFrame(neighbours, input, new Float64Array([64, 0, 0, 0, 0]),
    [0, 0.01, 0.01, 0.01, 0], 0.02, (from, to) => from === 0 && to === 1 ? null : 0.025);
  assert.equal(result.time[2], 0.045);
  assert.ok(Math.abs(result.time[3]! - 0.08) < 1e-12);
  assert.equal(result.kbps[3], 64);
  assert.equal(result.time[4], Infinity);
  assert.equal(result.sends[0], 1, 'capacity drops do not consume transmitted payload air time');
  assert.equal(input[3], Infinity, 'inputs remain unchanged');
});

test('have-map delivery is opt-in, deterministic, and rejects invalid inventory delays', () => {
  const network = { ...scene.network, measureS: 1, playS: 2,
    bluetooth: { ...scene.network.bluetooth, haveMapDelayS: 0.02 } };
  const options = { deviceIds: phones, mode: 'offload' as const, transport: 'datagram' as const };
  const a = simulateDelivery(scene, network, options);
  const b = simulateDelivery(scene, network, options);
  assert.deepEqual(a.devices, b.devices);
  assert.deepEqual(a.bluetoothSends, b.bluetoothSends);
  assert.deepEqual(a.availability, b.availability);
  assert.ok([...a.bluetoothSends.values()].some((sent) => sent > 0));
  const baseline = simulateDelivery(scene, { ...network, bluetooth: { ...network.bluetooth, haveMapDelayS: null } }, options);
  const total = (run: DeliveryRun) => [...run.bluetoothSends.values()].reduce((sum, sent) => sum + sent, 0);
  assert.ok(total(a) < total(baseline), 'delayed inventories reduce payload sends against the paired baseline');
  for (const haveMapDelayS of [-1, NaN, Infinity]) {
    assert.throws(() => simulateDelivery(scene, { ...network, bluetooth: { ...network.bluetooth, haveMapDelayS } }, options), RangeError);
  }
});

test('lost snapshots still take airtime and leave payloads without receipt knowledge', () => {
  const bt = { ...scene.network.bluetooth, capacityKbps: 700 };
  const network = { ...scene.network, adaptive: null, bandLimited: null, measureS: 1, playS: 2 };
  const options = { deviceIds: phones, mode: 'offload' as const, transport: 'datagram' as const };
  const baseline = simulateDelivery(scene, { ...network, bluetooth: { ...bt, haveMapDelayS: null } }, options);
  const scheduled = { ...network, bluetooth: { ...bt, haveMapDelayS: 0.02, haveMapSnapshots: { intervalS: 0.02, lossFraction: 1 } } };
  const lost = simulateDelivery(scene, scheduled, options);
  const repeat = simulateDelivery(scene, scheduled, options);
  assert.deepEqual(lost.bluetoothControlSends, repeat.bluetoothControlSends);
  assert.deepEqual(lost.availability, repeat.availability);
  assert.equal([...lost.bluetoothControlSends!.values()].reduce((sum, attempts) => sum + attempts, 0), 300 * lost.links.length);
  for (const [id, attempts] of lost.bluetoothControlSends!) {
    const additional = attempts * 66 * 8 / (3 * bt.capacityKbps * 1000);
    assert.ok(Math.abs(lost.bluetoothLoad.get(id)! - baseline.bluetoothLoad.get(id)! - additional) <= 0.0011, id);
  }
  assert.throws(() => simulateDelivery(scene, { ...scheduled, bluetooth: { ...scheduled.bluetooth, haveMapDelayS: null } }, options), RangeError);
});

test('a reconnect invalidates pre-outage inventory and snapshots interrupted in flight', () => {
  const intervalS = 0.04;
  const phaseS = mulberry32(7)() * intervalS;
  const offlineS = phaseS + 0.01;
  const onlineS = phaseS + 0.045;
  const contacts = interruptedLinks([{ id: 'a' }, { id: 'b' }], [{ peers: ['b', 'a'], startS: offlineS, endS: onlineS }]);
  const connected = contacts(0, 1)!;
  assert.equal(contacts(1, 0), connected);
  assert.equal(connected(offlineS, offlineS), false);
  assert.equal(connected(onlineS, onlineS), true);
  const link = snapshotLink({ intervalS, lossFraction: 0 }, 7, 0.12, connected);
  assert.equal(link.attempts, 2, 'one scheduled snapshot never leaves the disconnected link');
  assert.equal(link.knows(0, phaseS + 0.005, 0.005, 1), true);
  assert.equal(link.knows(0, onlineS + 0.001, 0.005, 1), false, 'a received snapshot no longer applies');
  assert.equal(link.knows(0, onlineS + 0.001, 0.03, 1), false, 'an in-flight snapshot is discarded');
  assert.equal(link.knows(0, phaseS + 0.1, 0.005, 1), true, 'fresh snapshots can include retained frames');
});

test('interruption after transmission charges airtime, while a disconnected link skips the send', () => {
  const contacts = interruptedLinks([{ id: 'a' }, { id: 'b' }], [{ peers: ['a', 'b'], startS: 0.01, endS: 0.03 }]);
  const run = (startS: number, duration: number) => forwardMeshFrame([[1], [0]], new Float64Array([startS, Infinity]),
    new Float64Array([64, 0]), [0, 0], null, () => duration, (_a, _b, start, end) => contacts(0, 1)!(start, end));
  assert.equal(run(0, 0.01).time[1], Infinity, 'an arrival at the disconnection instant is lost');
  assert.equal(run(0, 0.01).sends[0], 1);
  assert.equal(run(0.01, 0.02).time[1], Infinity);
  assert.equal(run(0.01, 0.02).sends[0], 0);
  assert.equal(run(0.03, 0.02).time[1], 0.05);
});

test('the booth loses only the last hop during its outage and resumes at the original deadline', () => {
  const booth = boothScene();
  const base = { ...booth.network, cells: [], frameS: 0.01, measureS: 1, playS: 2,
    bluetooth: { ...booth.network.bluetooth, haveMapDelayS: 0.02, haveMapSnapshots: { intervalS: 0.02, lossFraction: 0 } } };
  const options = { deviceIds: ['b1', 'b2', 'b3', 'b4'], mode: 'hybrid' as const };
  const cut = { peers: ['b3', 'b4'] as const, startS: 1.5, endS: 2 };
  const continuous = simulateDelivery(booth, base, options);
  const interrupted = simulateDelivery(booth, { ...base, bluetooth: { ...base.bluetooth, linkOutages: [cut] } }, options);
  const arrivals = interrupted.availability.get('b4')!;
  assert.ok(Math.abs(interrupted.devices.at(-1)!.boundS! - continuous.devices.at(-1)!.boundS!) < 0.001);
  assert.ok(arrivals.subarray(110, 125).every(Number.isFinite));
  assert.ok(arrivals.subarray(150, 180).every((time) => time === Infinity));
  assert.ok(arrivals.subarray(210, 250).every(Number.isFinite));
  assert.ok(interrupted.availability.get('b3')!.every(Number.isFinite));
  assert.equal(interrupted.bluetoothControlSends!.get('b4'), continuous.bluetoothControlSends!.get('b4')! - 25);
  const receiver = booth.devices.find(({ id }) => id === 'b4')!;
  const paLatency = booth.devices.find(({ kind }) => kind === 'pa')!.outputLatencyS;
  const gaps = freezeIntervals(interrupted, base, receiver, 0.4, paLatency);
  assert.equal(gaps.length, 1);
  assert.ok(gaps[0]![0] < 0.5 && gaps[0]![1] > 0.85);
  assert.throws(() => simulateDelivery(booth, { ...base, bluetooth: { ...base.bluetooth, linkOutages: [{ ...cut, endS: 1 }] } }, options), RangeError);
});

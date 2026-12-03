import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { before, test } from 'node:test';
import { Dsp } from 'projx-dsp';
import { AcousticPlanner } from 'projx-node-helper/spatial';
import { capabilitiesOf } from '../src/party/alignment.ts';
import { oracleCalibration, ORACLE_BAND_HZ } from '../src/calibration/oracle.ts';
import { signalPaths } from '../src/calibration/render.ts';
import { runCalibration, type CalibrationReport } from '../src/calibration/run.ts';
import { planInProcess } from '../src/transport/compare.ts';
import { arrivalsAt, metricsFor, type Playback } from '../src/world/field.ts';
import { OMNIDIRECTIONAL } from '../src/world/propagation.ts';
import { mulberry32 } from '../src/world/random.ts';
import { hillScene, PROBES, type Scene } from '../src/world/scene.ts';
import { onGround } from '../src/world/terrain.ts';

let dsp: Dsp;

before(async () => {
  dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
});

/** A quiet, flat field with the PA, the floor reference and three phones within 30 m. */
function quietField(mode: Scene['calibrationMode'] = 'probe'): Scene {
  const scene = hillScene();
  scene.calibrationMode = mode;
  scene.terrain = { ...scene.terrain, hills: [], slopeX: 0, slopeY: 0 };
  scene.reflectors = [];
  scene.structures = [];
  scene.noise = [];
  scene.musicDuringCalibration = false;
  scene.probe = PROBES.audible!;
  scene.estimator.temperatureC = scene.air.temperatureC;
  const keep = new Map<string, [number, number]>([['pa', [0, -22]], ['ref', [0, 0]], ['p1', [-18, 8]], ['p2', [20, 12]], ['p3', [-10, -15]]]);
  // Output latencies decide when devices sharing an announce slot actually sound.
  const latencies = new Map([['ref', 0.04], ['p1', 0.21], ['p2', 0.06], ['p3', 0.18]]);
  // Phones play through their own, omnidirectional loudspeakers: these tests measure ranging, not
  // radiation patterns.
  scene.devices = scene.devices.filter((device) => keep.has(device.id))
    .map(({ external: _external, ...device }) => device.kind === 'pa' ? device
      : { ...device, directivity: OMNIDIRECTIONAL, outputLatencyS: latencies.get(device.id)! });
  for (const device of scene.devices) [device.x, device.y] = keep.get(device.id)!;
  return scene;
}

test('in a quiet field every probe is heard, and phone-to-phone ranging is centimetre-accurate', () => {
  const report = runCalibration(quietField(), dsp);
  assert.equal(report.detectionRate, 1);
  assert.equal(report.slots, 5);
  for (const pair of report.pairs) {
    if (pair.a === 'pa' || pair.b === 'pa') {
      // One-way from the PA: the receiver's clock-sync residual (≤ 1.2 ms here) enters the range.
      assert.equal(pair.method, 'one-way', `${pair.a}–${pair.b}`);
      assert.ok(Math.abs(pair.errorM!) < 0.5, `${pair.a}–${pair.b}: ${pair.errorM} m`);
    } else {
      assert.equal(pair.method, 'two-way', `${pair.a}–${pair.b}`);
      assert.ok(Math.abs(pair.errorM!) < 0.08, `${pair.a}–${pair.b}: ${pair.errorM} m`);
    }
  }
  for (const device of report.devices) {
    assert.ok(Math.abs(device.latency.errorMs!) < 0.3, `${device.id} latency ${device.latency.errorMs} ms`);
    assert.ok(Math.abs(device.level.errorDb!) < 3, `${device.id} level ${device.level.errorDb} dB`);
    if (device.alignment) {
      assert.ok(device.alignment.calibrated);
      assert.ok(Math.abs(device.alignment.delayErrorMs) < 0.5, `${device.id} delay ${device.alignment.delayErrorMs} ms`);
    }
  }
  // What remains at the listening point is the clock-sync residual (about ±1 ms per phone).
  assert.ok(report.listeningPointSpreadMs < 3, `spread ${report.listeningPointSpreadMs} ms`);
});

test('rendered probes and the oracle keep two-way times reciprocal in uniform wind', (t) => {
  const scene = quietField();
  const [a, b] = ['p1', 'p2'].map((id) => scene.devices.find((device) => device.id === id)!);
  const calm = oracleCalibration(scene);
  scene.air.windMps = { x: 5, y: 0 };
  const rendered = runCalibration(scene, dsp);
  const windy = oracleCalibration(scene);
  const pair = rendered.pairs.find((entry) => entry.a === a!.id && entry.b === b!.id)!;
  assert.equal(pair.method, 'two-way');
  assert.ok(Math.abs(pair.errorM!) < 0.08);
  const propagation = (report: CalibrationReport) => report.observations[b!.id]!.find((entry) => entry.emitterId === a!.id)!.propagationS;
  const direct = signalPaths(scene, a!, b!, 1000).find((path) => path.kind === 'direct')!;
  const residualMs = (propagation(rendered) - direct.delayS) * 1000;
  assert.ok(residualMs > 1.4 && residualMs < 1.9, `${residualMs} ms`);
  assert.equal(propagation(windy), propagation(calm));
  const hostArrival = (report: CalibrationReport) => report.observations[b!.id]!.find((entry) => entry.emitterId === 'pa')!.propagationS;
  assert.ok(hostArrival(windy) < hostArrival(calm) - 0.0007);
  t.diagnostic(`Rendered ${pair.estimatedM} m range, ${residualMs.toFixed(2)} ms late if used as the downwind one-way time`);
});

test('rendered probes and the oracle average forward and reverse arrivals in wind shear', (t) => {
  const scene = quietField();
  scene.air.windMps = { x: 5, y: 0 };
  scene.air.windShearPerS = { x: 0.2, y: 0 };
  const a = scene.devices.find((device) => device.id === 'p1')!;
  const b = scene.devices.find((device) => device.id === 'p2')!;
  const [forward, reverse] = [[a, b], [b, a]].map(([from, to]) =>
    signalPaths(scene, from!, to!, 1_000).find((path) => path.kind === 'direct')!.delayS);
  const reciprocal = (forward! + reverse!) / 2;
  for (const report of [runCalibration(scene, dsp), oracleCalibration(scene)]) {
    const observation = report.observations[b.id]!.find((candidate) => candidate.emitterId === a.id)!;
    assert.equal(observation.method, 'two-way');
    const errorMs = (observation.propagationS - reciprocal) * 1_000;
    assert.ok(Math.abs(errorMs) < 0.25, `${report.mode}: ${errorMs} ms from the reciprocal time`);
    t.diagnostic(`${report.mode}: ${errorMs.toFixed(2)} ms from the reciprocal time, ${((observation.propagationS - forward!) * 1_000).toFixed(2)} ms from the directed time`);
  }
});

test('a wind shadow prevents reciprocal ranging even when the downwind path reaches the microphone', () => {
  const scene = quietField();
  scene.air.windShearPerS = { x: 0.2, y: 0 };
  const a = scene.devices.find((device) => device.id === 'p1')!;
  const b = scene.devices.find((device) => device.id === 'p2')!;
  Object.assign(a, { x: 0, y: 0, above: 0.1 });
  Object.assign(b, { x: 45, y: 0, above: 0.1 });
  const observation = (report: CalibrationReport) => report.observations[b.id]!.find((candidate) => candidate.emitterId === a.id);
  assert.equal(observation(oracleCalibration(scene)), undefined);
  assert.equal(observation(oracleCalibration(scene, { phoneRanging: 'one-way' }))?.method, 'one-way');
  a.clockUncertaintyS = 0.001;
  const guarded = observation(oracleCalibration(scene, { phoneRanging: 'precision-gated' }));
  assert.equal(guarded?.method, 'one-way');
  assert.ok(guarded.sigmaS > 0.0005);
});

test('directed wind observations align the same three audible sources at downstream listeners', (t) => {
  const scene = quietField();
  scene.air.windMps = { x: 5, y: 0 };
  scene.air.windShearPerS = { x: 0.2, y: 0 };
  scene.paLookaheadS = 0;
  scene.estimator.phoneSelfDistanceM = 0;
  const positions = new Map([['pa', [0, 100]], ['p1', [30, 96]], ['p2', [66, 85]], ['ref', [80, 0]]]);
  scene.devices = scene.devices.filter((device) => positions.has(device.id)).map(({ mic: _mic, ...device }) => ({
    ...device, x: positions.get(device.id)![0]!, y: 0, above: 1.5, programLevelDb: positions.get(device.id)![1]!,
    directivity: OMNIDIRECTIONAL, syncErrorS: 0, clockUncertaintyS: 0, selfDistanceM: 0,
  }));

  const compare = (phoneRanging: 'one-way' | 'two-way' | 'precision-gated') => {
    const report = oracleCalibration(scene, { phoneRanging });
    const plan = planInProcess(scene, report, ['p1', 'p2'], 'ideal', 'datagram');
    const playback = new Map<string, Playback>();
    for (const [id, delayS] of plan.delays) {
      const timingErrorS = scene.devices.find((device) => device.id === id)!.syncErrorS;
      playback.set(id, { delayS, gainDb: 0, timingErrorS, bandGainsDb: plan.gains.get(id)! });
    }
    const spreads = [75, 80, 85, 90, 95, 100].flatMap((x) => {
      const arrivals = arrivalsAt(scene, playback, onGround(scene.terrain, x, 0, 1.5), ORACLE_BAND_HZ[3], {});
      const levels = arrivals.map((arrival) => arrival.levelDb);
      return arrivals.length === 3 && Math.max(...levels) - Math.min(...levels) < 10 ? [metricsFor(arrivals).spreadMs] : [];
    });
    const aligned = plan.status.speakers.filter((speaker) => speaker.state === 'aligned' && /^p[12]$/.test(speaker.peerId)).length;
    return { aligned, spreads };
  };

  const reciprocal = compare('two-way');
  const directed = compare('one-way');
  assert.equal(reciprocal.aligned, 2);
  assert.equal(directed.aligned, 2);
  assert.equal(reciprocal.spreads.length, 6);
  assert.equal(directed.spreads.length, 6);
  assert.ok(Math.min(...reciprocal.spreads) > 1);
  assert.ok(Math.max(...directed.spreads) < 0.1);
  t.diagnostic(`Ideal worst listener spread: ${Math.max(...reciprocal.spreads).toFixed(3)} ms with reciprocal times, ${Math.max(...directed.spreads).toFixed(3)} ms with directed times`);

  const originalSeed = scene.seed;
  for (const uncertaintyMs of [0.1, 0.25, 0.75, 1.5]) {
    const comparisons = Array.from({ length: 16 }, (_, index) => {
      scene.seed = originalSeed + index;
      const random = mulberry32(scene.seed);
      for (const device of scene.devices) {
        if (device.kind === 'pa') continue;
        device.clockUncertaintyS = uncertaintyMs / 1000;
        device.syncErrorS = (2 * random() - 1) * device.clockUncertaintyS;
      }
      const twoWay = compare('two-way');
      const oneWay = compare('one-way');
      const gated = compare('precision-gated');
      assert.deepEqual(gated, uncertaintyMs === 0.1 ? oneWay : twoWay);
      return { 'two-way': twoWay, 'one-way': oneWay, 'precision-gated': gated };
    });
    for (const method of ['two-way', 'one-way', 'precision-gated'] as const) {
      const spreads = comparisons.flatMap((result) => result[method].spreads);
      const good = spreads.filter((spread) => spread <= 1).length;
      const aligned = comparisons.reduce((sum, result) => sum + result[method].aligned, 0);
      t.diagnostic(`${uncertaintyMs} ms ${method}: ${aligned}/32 phones aligned, ${good}/${spreads.length}/96 listener trials within 1 ms / three audible sources / total`);
      if (uncertaintyMs === 0.1 && method === 'precision-gated') assert.ok(good >= 80);
    }
  }
});

test('coded announces range every pair as well as one probe per slot, in 3 slots instead of 5', () => {
  const report = runCalibration(quietField('announce'), dsp);
  assert.equal(report.slots, 3);
  assert.equal(report.announce?.misidentified, 0);
  assert.ok(report.announce!.selfCancellationDb! > 18, `cancellation ${report.announce!.selfCancellationDb} dB`);
  // The PA sounds alone: 32 dB louder than a phone, it would bury their codes.
  const colors = report.announce!.colors;
  assert.ok(Object.entries(colors).every(([id, color]) => id === 'pa' || color.slot !== colors.pa!.slot));
  for (const pair of report.pairs) {
    assert.ok(pair.estimatedM !== null, `${pair.a}–${pair.b} unranged`);
    if (pair.a !== 'pa' && pair.b !== 'pa') {
      assert.equal(pair.method, 'two-way', `${pair.a}–${pair.b}`);
      assert.ok(Math.abs(pair.errorM!) < 0.08, `${pair.a}–${pair.b}: ${pair.errorM} m`);
    }
  }
});

test('a dancing phone: Doppler hides its announces unless microphones search reading rates', () => {
  const run = (search: boolean) => {
    const scene = quietField('announce');
    scene.estimator.dopplerSearch = search;
    scene.devices.find((device) => device.id === 'p1')!.velocity = { x: 1.2, y: 0 };
    return runCalibration(scene, dsp);
  };
  const ranged = (report: CalibrationReport) => report.pairs.filter((pair) => (pair.a === 'p1' || pair.b === 'p1') && pair.estimatedM !== null);
  // At 0.4 to 1.2 m/s of closing speed the copies are 1000 to 3500 ppm off their references. The
  // matched filter then peaks at the wrong lag: ranges come out metres wrong rather than missing.
  const blind = run(false);
  assert.ok(ranged(blind).some((pair) => pair.rejected || Math.abs(pair.errorM!) > 0.5), JSON.stringify(ranged(blind)));
  const searching = run(true);
  assert.equal(searching.announce?.misidentified, 0);
  assert.equal(ranged(searching).length, 4, JSON.stringify(searching.pairs));
  for (const pair of ranged(searching)) {
    assert.ok(!pair.rejected && Math.abs(pair.errorM!) < (pair.method === 'two-way' ? 0.1 : 0.5), JSON.stringify(pair));
  }
  // The matching rate gives most paths' closing speed to a few centimetres per second. Up-chirp chips on
  // a linear hop pattern trade delay for Doppler along a ridge, so a rate can also land up to the edge
  // of the window the shared velocities predict (±0.3 m/s here).
  const moving = searching.announce!.moving.filter((entry) => entry.emitterId === 'p1' || entry.receiverId === 'p1');
  assert.ok(moving.length >= 6, JSON.stringify(moving));
  const errors = moving.map((entry) => Math.abs(entry.estimatedRadialMps - entry.trueRadialMps)).sort((a, b) => a - b);
  assert.ok(errors[errors.length >> 1]! < 0.05, JSON.stringify(moving));
  assert.ok(errors.at(-1)! < 0.35, JSON.stringify(moving));
});

test('§9 observations: propagation times from ranging, the floor reference never an emitter', () => {
  const scene = quietField('announce');
  const report = runCalibration(scene, dsp);
  const c = 331.3 * Math.sqrt(1 + scene.estimator.temperatureC / 273.15);
  for (const [receiver, observations] of Object.entries(report.observations)) {
    for (const observation of observations) {
      assert.notEqual(observation.emitterId, 'ref');
      assert.ok(observation.relevance >= 0 && observation.relevance <= 1);
      if (observation.method === 'self') {
        assert.equal(observation.emitterId, receiver);
        continue;
      }
      const pair = report.pairs.find((entry) => [entry.a, entry.b].sort().join() === [receiver, observation.emitterId].sort().join())!;
      // The pair's range is reported to the millimetre (3 µs).
      assert.ok(Math.abs(observation.propagationS - pair.estimatedM! / c) < 3e-6);
      // Two-way times carry centimetres of error; one-way ones the clock-sync uncertainty.
      assert.ok(observation.method === 'two-way' ? observation.sigmaS < 1e-4 : observation.sigmaS >= 2.5e-4, JSON.stringify(observation));
    }
  }
});

test('on the hill, announces name every speaker right and range more pairs than probes, in a quarter of the slots', () => {
  const probeScene = hillScene();
  probeScene.calibrationMode = 'probe';
  const probe = runCalibration(probeScene, dsp);
  const scene = hillScene();
  scene.calibrationMode = 'announce';
  const announce = runCalibration(scene, dsp);
  const ranged = (report: CalibrationReport) => report.pairs.filter((pair) => pair.estimatedM !== null && !pair.rejected);
  assert.equal(announce.announce?.misidentified, 0);
  assert.equal(announce.slots, 3);
  assert.equal(probe.slots, 12);
  assert.ok(ranged(announce).length >= ranged(probe).length, `${ranged(announce).length} vs ${ranged(probe).length}`);
  assert.ok(ranged(announce).every((pair) => Math.abs(pair.errorM!) < 1), JSON.stringify(ranged(announce)));
});

test('the planner aligns only what it can verify: poor clock sync leaves phones out, good sync aligns them with the PA', () => {
  const planFor = (syncScale: number) => {
    const scene = hillScene();
    scene.calibrationMode = 'announce';
    for (const device of scene.devices) {
      device.syncErrorS *= syncScale;
      device.clockUncertaintyS *= syncScale;
    }
    const report = runCalibration(scene, dsp);
    const planner = new AcousticPlanner();
    for (const device of scene.devices) planner.addMember(device.id, device.kind === 'pa' ? 'host' : 'speaker');
    for (const device of scene.devices) {
      planner.report(device.id, {
        ...capabilitiesOf(device, scene.paLookaheadS),
        observations: (report.observations[device.id] ?? []).map((observation) => ({
          peerId: observation.emitterId,
          band: observation.band,
          propagationNanos: Math.round(observation.propagationS * 1e9),
          sigmaNanos: Math.round(observation.sigmaS * 1e9),
          ageNanos: 0,
          relevance: observation.relevance,
        })),
      }, 0);
    }
    return { plans: planner.solve(0), status: planner.status(), scene };
  };
  // ±1.4 ms of sync residual: a one-way PA time can be checked to 1 ms (κσ ≤ ε_t) only for a phone
  // whose own sync happens to be good; one within 1 ms may still play on the PA's front, fused with it
  // (PROTOCOL §10.7); the phones with poor sync are all left out.
  const poor = planFor(1);
  const uncertainty = (id: string) => poor.scene.devices.find((device) => device.id === id)!.clockUncertaintyS;
  const stateOf = (id: string) => poor.status.speakers.find((speaker) => speaker.peerId === id)?.state;
  const playable = (id: string) => 2 * uncertainty(id) <= 0.001 || (stateOf(id) === 'wavefront' && uncertainty(id) <= 0.001);
  assert.ok([...poor.plans.keys()].every((id) => id === 'pa' || playable(id)), [...poor.plans.keys()].join());
  assert.ok(poor.plans.size <= 3, [...poor.plans.keys()].join());
  const good = planFor(0.3);
  assert.equal(good.status.coherent, true);
  assert.ok(good.plans.has('pa') && good.plans.size >= 4, [...good.plans.keys()].join());
});

test('near-ultrasonic phone probes do not carry 150 m: that pair stays unranged', () => {
  const scene = quietField();
  scene.probe = PROBES.ultrasonic!;
  scene.devices.find((device) => device.id === 'p3')!.x = 150;
  const report = runCalibration(scene, dsp);
  const far = report.pairs.find((pair) => pair.a === 'p1' && pair.b === 'p3')!;
  assert.equal(far.estimatedM, null);
  const near = report.pairs.find((pair) => pair.a === 'ref' && pair.b === 'p1')!;
  assert.equal(near.method, 'two-way');
});

test('the detectors find nothing in pure noise', () => {
  for (const mode of ['probe', 'announce'] as const) {
    const scene = quietField(mode);
    for (const device of scene.devices) device.probeLevelDb = -40;
    const report = runCalibration(scene, dsp);
    assert.equal(report.pairs.filter((pair) => pair.estimatedM !== null).length, 0, mode);
  }
});

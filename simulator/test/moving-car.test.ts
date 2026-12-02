import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Dsp } from 'projx-dsp';
import { FS } from '../src/experiments/codec-bench.ts';
import { MotionPlayout, movingCarAudition, runMovingCar } from '../src/experiments/moving-car.ts';
import { HelperPeer } from '../src/party/helper-peer.ts';
import { startSimulator } from '../src/server/app.ts';
import { simulateDelivery } from '../src/transport/delivery.ts';
import { speedOfSound } from '../src/world/atmosphere.ts';
import { FESTIVAL_PHONES } from '../src/world/festival.ts';
import { CAR_TRIAL_SECONDS, movingCarScene } from '../src/world/moving-car.ts';

test('a 100 km/h car tracks the PA wavefront through closest approach with a continuous PCM cursor', async () => {
  const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
  // A 15-second 44.1 kHz excerpt can have one fewer sample after resampling to 48 kHz.
  const program = new Float32Array((CAR_TRIAL_SECONDS + 1) * FS - 1);
  const markersS = [2, 6.8, 11];
  for (const stamp of markersS) program[Math.round((stamp + 1) * FS)] = 1;

  const result = runMovingCar(dsp, program);
  assert.equal(result.pcm.length, CAR_TRIAL_SECONDS * FS);
  assert.equal(result.unavailableFrames, 0);
  assert.equal(result.fadedFrames, 959); // the 20 ms startup ramp completes on sample 960
  assert.ok(result.maxFixedErrorMs > 400);
  assert.ok(result.maxErrorMs < 1);
  assert.ok(result.maxRate > 1.07 && result.minRate < 0.93);
  assert.ok(result.maxRateStep <= 0.5 / FS + 1e-12);
  assert.ok(result.minCursorStep >= 0.88 - 1e-9 && result.maxCursorStep <= 1.12 + 1e-9);

  // Measure marker arrivals directly in PCM against the intersection of each PA wave and the road.
  for (const stamp of markersS) {
    let arrivalS = stamp;
    for (let iteration = 0; iteration < 16; iteration++) {
      arrivalS = stamp + Math.hypot((arrivalS - 7) * (100 / 3.6), 60) / speedOfSound(20);
    }
    const expected = arrivalS * FS;
    let peak = Math.floor(expected) - 2_400;
    for (let i = peak + 1; i <= expected + 2_400; i++) {
      if (result.pcm[i]! > result.pcm[peak]!) peak = i;
    }
    assert.ok(result.pcm[peak]! > 0.5);
    assert.ok(Math.abs(peak - expected) < FS / 1_000, `peak ${peak} expected ${expected}`);
  }
});

test('motion loss fades in 20 ms and fresh timing can re-anchor a silent cursor', () => {
  const playout = new MotionPlayout();
  const nanosAt = (frame: number) => Math.round(frame * 1e9 / FS);
  const cutoff = FS / 4;
  const fadeFrames = FS / 50;
  const anchor = { measuredAtNanos: 0, delayNanos: 300_000_000, delayRate: -0.05 };
  assert.equal(playout.observe(anchor, 0), true);
  assert.equal(playout.observe({ ...anchor, delayNanos: 100_000_000 }, 1), false);
  assert.equal(playout.observe({ ...anchor, measuredAtNanos: 2 }, 1), false);
  assert.equal(playout.observe({ ...anchor, measuredAtNanos: 1, delayRate: -1 }, 1), false);
  assert.equal(playout.observe({ ...anchor, measuredAtNanos: 1 }, 300_000_000), false);
  for (let i = 0; i <= cutoff; i++) playout.advance(nanosAt(i), 100_000_000);
  assert.equal(playout.gain, 1);
  assert.ok(Math.abs(playout.rate - 1.05) < 0.00001);
  for (let i = 1; i <= fadeFrames; i++) {
    const previousRate = playout.rate;
    playout.advance(nanosAt(cutoff + i), 100_000_000);
    assert.equal(playout.gain, (fadeFrames - i) / fadeFrames);
    assert.ok(Math.abs(playout.rate - previousRate) <= 0.5 / FS + 1e-12);
  }
  const resumedAt = nanosAt(cutoff + fadeFrames + 1);
  assert.equal(playout.observe({ measuredAtNanos: resumedAt, delayNanos: 150_000_000, delayRate: 0.04 }, resumedAt), true);
  playout.advance(resumedAt, 180_000_000);
  assert.equal(playout.gain, 0);
  playout.advance(nanosAt(cutoff + fadeFrames + 2), 100_000_000);
  assert.equal(playout.gain, 1 / fadeFrames);
  assert.ok(playout.delayS > 0.15 && playout.delayS < 0.150002);
  assert.equal(playout.rate, 0.96);
});

test('the festival includes two car endpoints alongside all its other speakers and keeps hybrid delivery', () => {
  const scene = movingCarScene();
  const phoneIds = scene.devices.filter(({ kind }) => kind === 'phone').map(({ id }) => id);
  assert.equal(phoneIds.length, FESTIVAL_PHONES + 2);
  assert.deepEqual(scene.devices.filter(({ audition }) => audition === 'moving-car').map(({ id }) => id), ['c1', 'c2']);
  assert.equal(scene.network.mode, 'offload');
  assert.equal(scene.network.transport, 'datagram');
  assert.equal(scene.network.bitrateKbps, 64);
  assert.equal(scene.network.frameS, 0.01);
  const delivery = simulateDelivery(scene, scene.network, { deviceIds: phoneIds, mode: scene.network.mode });
  for (const id of ['c1', 'c2']) {
    const car = delivery.devices.find(({ deviceId }) => deviceId === id);
    assert.ok(car && car.boundS !== null, `${id} has a usable delivery bound with the full crowd`);
  }
  const car = scene.devices.find(({ id }) => id === 'c2')!;
  Object.assign(car, { x: 60, y: 0 });
  const outsideMesh = simulateDelivery(scene, scene.network, { deviceIds: phoneIds, mode: scene.network.mode });
  assert.equal(outsideMesh.devices.find(({ deviceId }) => deviceId === 'c2')?.boundS, null);
});

test('both debug cars receive the car PCM over the booth bridge after the current host calibrates', { timeout: 20_000 }, async (t) => {
  const scene = movingCarScene();
  // Keep the focused bridge lifecycle test small while preserving the festival's delivery settings.
  scene.devices = scene.devices.filter(({ id }) => ['pa', 'f1', 'c1', 'c2'].includes(id));
  const { simulation, url, helperUrl, close } = await startSimulator({ scene, port: 0, helperPort: 0, calibrationDebounceMs: 60_000 });
  t.after(close);
  const deviceIds = ['c1', 'c2'];
  const listen = async (deviceId: string) => (await fetch(`${url}api/bridge?device=${deviceId}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'simulator.listen' }),
  })).json() as Promise<{ ok: boolean; result?: { waveBase64: string }; error?: { code: string } }>;

  simulation.calibrate();
  assert.equal((await listen('c1')).ok, true, 'the virtual DJ already has a calibration round');
  simulation.updateSettings({ autoPlayers: false });
  const host = await HelperPeer.connect(helperUrl);
  t.after(() => host.close());
  const { sessionCode } = await host.request({ type: 'session.create', name: 'Road party' }, 'session.created');
  assert.ok(typeof sessionCode === 'string');
  await simulation.update();
  for (const id of deviceIds) {
    await simulation.join(id, sessionCode);
    assert.equal(simulation.details(id)?.simulatorAudio, undefined);
    assert.equal((await listen(id)).error?.code, 'simulator_audio_unavailable');
  }
  simulation.calibrate();

  const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
  const reference = movingCarAudition(dsp, 4, scene.seed);
  for (const id of deviceIds) {
    assert.equal(simulation.details(id)?.simulatorAudio, true);
    const response = await listen(id);
    assert.equal(response.ok, true);
    const wave = Buffer.from(response.result!.waveBase64, 'base64');
    assert.equal(wave.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wave.readUInt16LE(20), 1);
    assert.equal(wave.readUInt16LE(22), 1);
    assert.equal(wave.readUInt32LE(24), FS);
    assert.equal(wave.length, 44 + 4 * FS * 2);
    assert.equal(wave.readInt16LE(44), 0);
    assert.equal(wave.readInt16LE(wave.length - 2), 0);
    let programEnergy = 0, residualEnergy = 0;
    for (let frame = FS / 50; frame < reference.length - FS / 50; frame++) {
      const sample = wave.readInt16LE(44 + 2 * frame) / 32767;
      const expected = reference[frame]! * 0.18;
      assert.ok(Math.abs(sample) <= 0.181);
      programEnergy += expected ** 2;
      residualEnergy += (sample - expected) ** 2;
    }
    assert.ok(programEnergy > 0);
    assert.ok(residualEnergy < programEnergy * 0.01, `cabin program is missing or altered for ${id}`);
  }
  simulation.leave('c1');
  assert.equal((await listen('c1')).error?.code, 'simulator_audio_unavailable');
  assert.equal((await listen('c2')).ok, true);
});

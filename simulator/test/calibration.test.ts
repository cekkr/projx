import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { before, test } from 'node:test';
import { Dsp } from 'appx-dsp';
import { runCalibration } from '../src/calibration/run.ts';
import { hillScene, PROBES, type Scene } from '../src/world/scene.ts';

let dsp: Dsp;

before(async () => {
  dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('appx-dsp/appx-dsp.wasm'))));
});

/** A quiet, flat field with the PA, the floor reference and three phones within 30 m. */
function quietField(): Scene {
  const scene = hillScene();
  scene.terrain = { ...scene.terrain, hills: [], slopeX: 0, slopeY: 0 };
  scene.reflectors = [];
  scene.noise = [];
  scene.musicDuringCalibration = false;
  scene.probe = PROBES.audible!;
  scene.estimator.temperatureC = scene.air.temperatureC;
  const keep = new Map<string, [number, number]>([['pa', [0, -22]], ['ref', [0, 0]], ['p1', [-18, 8]], ['p2', [20, 12]], ['p3', [-10, -15]]]);
  scene.devices = scene.devices.filter((device) => keep.has(device.id));
  for (const device of scene.devices) [device.x, device.y] = keep.get(device.id)!;
  return scene;
}

test('in a quiet field every probe is heard, and phone-to-phone ranging is centimetre-accurate', () => {
  const report = runCalibration(quietField(), dsp);
  assert.equal(report.detectionRate, 1);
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

test('the detector finds nothing in pure noise', () => {
  const scene = quietField();
  for (const device of scene.devices) device.probeLevelDb = -40;
  const report = runCalibration(scene, dsp);
  assert.equal(report.pairs.filter((pair) => pair.estimatedM !== null).length, 0);
});

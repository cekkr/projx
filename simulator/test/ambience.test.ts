// The room's noise at a phone's microphone while the party plays (calibration/ambience.ts, BRIDGE §4
// `room.noiseDb`): measured through the dsp FFT, scored against the scene's true noise.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { before, test } from 'node:test';
import { Dsp } from 'projx-dsp';
import { capturedBandLevels, measureAmbience } from '../src/calibration/ambience.ts';
import { digitalToSpl } from '../src/calibration/render.ts';
import type { Playback } from '../src/world/field.ts';
import { hillScene } from '../src/world/scene.ts';

let dsp: Dsp;
before(async () => {
  dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
});

const full: Playback = { delayS: 0, gainDb: 0, timingErrorS: 0 };

test('one capture includes adjacent-band leakage and counts edge power once', () => {
  const scene = hillScene();
  const amplitude = 0.1;
  const pcm = Float32Array.from({ length: 48_000 }, (_, i) =>
    amplitude * Math.sin(2 * Math.PI * 298 * i / scene.sampleRate));
  const levels = capturedBandLevels(scene, dsp, pcm);
  const total = digitalToSpl(scene, amplitude / Math.SQRT2);
  const adjacentPower = 10 ** ((levels[1]! - total) / 10) + 10 ** ((levels[2]! - total) / 10);
  assert.ok(Math.abs(adjacentPower - 1) < 0.01, JSON.stringify(levels));
  assert.ok(levels[2]! > total - 8 && levels[2]! < levels[1]!, JSON.stringify(levels));
  assert.ok(levels[4]! < total - 50, JSON.stringify(levels));
});

test('in a silent party every phone measures the room within 1 dB, and every band within 2 dB', () => {
  const scene = hillScene();
  for (const phone of scene.devices.filter((device) => device.kind === 'phone')) {
    const ambience = measureAmbience(scene, dsp, phone, new Map());
    assert.ok(ambience.noiseDb !== null, phone.id);
    assert.ok(Math.abs(ambience.noiseDb - ambience.trueNoiseDb) < 1, JSON.stringify(ambience));
    for (const band of ambience.bands) assert.ok(Math.abs(band.noiseDb! - band.trueNoiseDb) < 2, JSON.stringify(band));
  }
  // Seeded: the same scene measures the same.
  const phone = scene.devices.find((device) => device.kind === 'phone')!;
  assert.deepEqual(measureAmbience(scene, dsp, phone, new Map()), measureAmbience(scene, dsp, phone, new Map()));
});

test('a phone playing the program cannot hear the room over its own residual; silent, it can away from the PA', () => {
  const scene = hillScene();
  const all = new Map(scene.devices.filter((device) => device.kind !== 'reference').map((device) => [device.id, full]));
  let measuredSilent = 0;
  let maskedPlaying = 0;
  for (const phone of scene.devices.filter((device) => device.kind === 'phone')) {
    // Its own loudspeaker a hand's width away: 25 dB of cancellation leaves the program over the room.
    const playing = measureAmbience(scene, dsp, phone, all);
    if (playing.noiseDb === null) maskedPlaying++;
    else assert.ok(Math.abs(playing.noiseDb - playing.trueNoiseDb) < 2, JSON.stringify(playing));
    const silent = measureAmbience(scene, dsp, phone, new Map([...all].filter(([id]) => id !== phone.id)));
    if (silent.noiseDb === null) continue;
    measuredSilent++;
    // What it reports is the room, not the program it removed (within the residual estimate's error).
    assert.ok(Math.abs(silent.noiseDb - silent.trueNoiseDb) < 2, JSON.stringify(silent));
  }
  assert.ok(maskedPlaying >= 7, `${maskedPlaying} of 10 masked while playing`);
  assert.ok(measuredSilent >= 4, `${measuredSilent} phones heard the room`);
});

test('next to the PA the program masks the room even with the phone silent', () => {
  const scene = hillScene();
  const pa = scene.devices.find((device) => device.kind === 'pa')!;
  const nearest = scene.devices.filter((device) => device.kind === 'phone')
    .sort((a, b) => Math.hypot(a.x - pa.x, a.y - pa.y) - Math.hypot(b.x - pa.x, b.y - pa.y))[0]!;
  const ambience = measureAmbience(scene, dsp, nearest, new Map([[pa.id, full]]));
  assert.equal(ambience.noiseDb, null, JSON.stringify(ambience));
  assert.ok(ambience.bands.filter((band) => band.noiseDb === null).length > 3);
});

test('a saturated room capture does not produce a noise estimate from clipping artifacts', () => {
  const scene = hillScene();
  scene.micSensitivityDbfs = 30;
  const phone = scene.devices.find((device) => device.kind === 'phone')!;
  const ambience = measureAmbience(scene, dsp, phone, new Map());
  assert.equal(ambience.noiseDb, null);
  assert.ok(ambience.bands.every((band) => band.noiseDb === null));
});

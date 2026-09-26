// Hearing the venue (world/auralize.ts): paths become per-speaker stereo impulse responses with the
// right delay, level, band balance and direction; the simulation serves them for any listener.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AURAL_SAMPLE_RATE, BAND_KERNEL_LENGTH, bandKernels, listenerTaps, renderResponses } from '../src/world/auralize.ts';
import type { Playback } from '../src/world/field.ts';
import { hillScene, LISTENER_HEIGHT_M, type Scene } from '../src/world/scene.ts';
import { onGround } from '../src/world/terrain.ts';

/** The hill's PA and one phone on flat, empty ground. */
function field(): Scene {
  const hill = hillScene();
  return {
    ...hill,
    terrain: { bounds: { minX: -200, maxX: 200, minY: -150, maxY: 150 }, base: 0, slopeX: 0, slopeY: 0, hills: [] },
    reflectors: [], structures: [],
    devices: hill.devices.filter((device) => device.id === 'pa' || device.id === 'p1')
      .map((device) => (device.id === 'pa' ? { ...device, x: 0, y: 0 } : { ...device, x: 40, y: 0, tiltDeg: 0, facingDeg: 270 })),
  };
}

const energy = (samples: Float32Array) => samples.reduce((total, value) => total + value * value, 0);

/** Energy of a response below `hz` (a crude DFT over the bins below it). */
function energyBelow(samples: Float32Array, hz: number): number {
  const n = samples.length;
  let total = 0;
  for (let k = 1; k * AURAL_SAMPLE_RATE / n < hz; k++) {
    let re = 0;
    let im = 0;
    for (let i = 0; i < n; i++) {
      re += samples[i]! * Math.cos((2 * Math.PI * k * i) / n);
      im -= samples[i]! * Math.sin((2 * Math.PI * k * i) / n);
    }
    total += re * re + im * im;
  }
  return total / n;
}

test('the band filters add up to one delayed impulse', () => {
  const kernels = bandKernels();
  const half = (BAND_KERNEL_LENGTH - 1) / 2;
  for (let i = 0; i < BAND_KERNEL_LENGTH; i++) {
    const sum = kernels.reduce((total, kernel) => total + kernel[i]!, 0);
    assert.ok(Math.abs(sum - (i === half ? 1 : 0)) < 1e-9, `sample ${i}: ${sum}`);
  }
});

test('each speaker arrives when it should, from where it is, with its own sound', () => {
  const scene = field();
  const playback = new Map<string, Playback>([
    ['pa', { delayS: 0, gainDb: 0, timingErrorS: 0 }],
    ['p1', { delayS: 0.1, gainDb: 0, timingErrorS: 0 }],
  ]);
  // A listener halfway between the PA (west) and the phone (east), facing north.
  const point = onGround(scene.terrain, 20, 0, LISTENER_HEIGHT_M);
  const rendered = renderResponses(listenerTaps(scene, playback, point), 0);
  const pa = rendered.speakers.find((speaker) => speaker.deviceId === 'pa')!;
  const phone = rendered.speakers.find((speaker) => speaker.deviceId === 'p1')!;
  assert.equal(pa.offsetS, 0);
  // Both are about 20 m away, so the phone's 100 ms delay is all that separates them.
  assert.ok(Math.abs(phone.offsetS - 0.1) < 0.002, `${phone.offsetS}`);
  assert.ok(pa.levelDb > phone.levelDb + 20, `${pa.levelDb} against ${phone.levelDb}`);
  // The PA is on the left, the phone on the right.
  assert.ok(energy(pa.left) > 2 * energy(pa.right));
  assert.ok(energy(phone.right) > 2 * energy(phone.left));
  // A phone plays no bass; the PA does.
  const share = (samples: Float32Array) => energyBelow(samples.subarray(0, 8192), 150) / energy(samples.subarray(0, 8192));
  assert.ok(share(phone.right) < share(pa.left) / 10, `${share(phone.right)} against ${share(pa.left)}`);
});

test('nothing renders when nobody plays', () => {
  const scene = field();
  const rendered = renderResponses(listenerTaps(scene, new Map(), onGround(scene.terrain, 0, 10, LISTENER_HEIGHT_M)), 0);
  assert.deepEqual(rendered.speakers, []);
});

// The sound-front animations (src/results/maps.ts): a speaker's front fades out at its reach in each
// direction, through its pattern, not in a circle.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FRONT_DIRECTIONS, frontReach } from '../src/results/maps.ts';
import { hillScene, phone, type Scene } from '../src/world/scene.ts';
import { externalSpeaker } from '../src/world/speakers.ts';

const flat: Scene = { ...hillScene(), terrain: { bounds: { minX: -500, maxX: 500, minY: -500, maxY: 500 }, base: 0, slopeX: 0, slopeY: 0, hills: [] }, reflectors: [], structures: [] };
const neutral = { delayS: 0, gainDb: 0, timingErrorS: 0 };
/** The reach towards an azimuth, degrees clockwise from north. */
const towards = (reach: Float64Array, azimuthDeg: number) => reach[Math.round((azimuthDeg / 360) * FRONT_DIRECTIONS) % FRONT_DIRECTIONS]!;

test("a horn's mids and treble carry far along its aim and much less behind; its bass all around", () => {
  // A PA top aimed east.
  const top = { ...phone('t', 'PA top', 0, 0, 0), external: externalSpeaker('pa-top', { dx: 0, dy: 0, above: 2.4, aim: 90 }) };
  const highs = frontReach(flat, top, { ...neutral, bandGainsDb: [null, null, null, 0, 0, 0] });
  assert.ok(towards(highs, 90) > 300, `on axis ${towards(highs, 90)} m`);
  assert.ok(towards(highs, 270) < towards(highs, 90) / 2, `behind ${towards(highs, 270)} m, on axis ${towards(highs, 90)} m`);
  // Symmetric about its axis.
  assert.ok(Math.abs(towards(highs, 0) - towards(highs, 180)) / towards(highs, 0) < 0.01);
  // Its bass is long against the box: nearly the same reach behind it.
  const bass = frontReach(flat, top, { ...neutral, bandGainsDb: [0, null, null, null, null, null] });
  assert.ok(towards(bass, 270) > 0.8 * towards(bass, 90), `bass behind ${towards(bass, 270)} m, on axis ${towards(bass, 90)} m`);
});

test('a front shrinks with its plan, and a fully muted plan carries nowhere', () => {
  const boombox = { ...phone('b', 'Boombox', 0, 0, 0), external: externalSpeaker('bt-party', { dx: 0, dy: 0, above: 0.6, aim: 0 }) };
  const full = frontReach(flat, boombox, neutral);
  const down = frontReach(flat, boombox, { ...neutral, bandGainsDb: [-12, -12, -12, -12, -12, -12] });
  assert.ok(towards(down, 0) < towards(full, 0) / 2.5, `${towards(down, 0)} against ${towards(full, 0)} m`);
  assert.ok(frontReach(flat, boombox, { ...neutral, bandGainsDb: [null, null, null, null, null, null] }).every((metres) => metres === 0));
});

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, test } from 'node:test';
import { Dsp } from '../src/index.ts';

let dsp: Dsp;

before(async () => {
  dsp = await Dsp.instantiate(await readFile(new URL('../build/projx-dsp.wasm', import.meta.url)));
});

// An independent double-precision reference of the recovered 2014 simpleWhisky() (angular arcs, range
// aperture, finite sine window), with the line and two-sample repairs.
const TAU = 2 * Math.PI;
interface Triplet { line: boolean; y0: number; y2: number; oY: number; r: number; a0: number; d01: number; a1: number; d12: number }
function fit(y0: number, y1: number, y2: number): Triplet {
  const apr = Math.max(Math.abs(y0 - y1), Math.abs(y1 - y2), Math.abs(y0 - y2));
  const line = { line: true, y0, y2, oY: 0, r: 0, a0: 0, d01: 0, a1: 0, d12: 0 };
  if (!(apr > 0)) return line;
  const [bx, by, cx, cy, dx, dy] = [0, y0 / apr, 1, y1 / apr, 2, y2 / apr];
  const temp = cx * cx + cy * cy, bc = (bx * bx + by * by - temp) / 2, cd = (temp - dx * dx - dy * dy) / 2;
  const det = (bx - cx) * (cy - dy) - (cx - dx) * (by - cy);
  if (Math.abs(det) < 0.5e-9) return line;
  const oX = (bc * (cy - dy) - cd * (by - cy)) / det, oY = ((bx - cx) * cd - (cx - dx) * bc) / det;
  const r = Math.hypot(oX - bx, oY - by);
  const angle = (x: number, y: number) => { const t = Math.acos(Math.max(-1, Math.min(1, (x - oX) / r))); return (y - oY) / r < 0 ? TAU - t : t; };
  const t0 = angle(bx, by), t1 = angle(cx, cy), t2 = angle(dx, dy), verse = t1 > t0 ? 1 : -1;
  const arc = (a: number, z: number) => (verse > 0 ? (z < a ? z + TAU : z) - a : a - (z > a ? z - TAU : z));
  return { line: false, y0, y2, oY: oY * apr, r: r * apr, a0: t0, d01: verse * arc(t0, t1), a1: t1, d12: verse * arc(t1, t2) };
}
function at(t: Triplet, s: number): number {
  if (t.line) return t.y0 + (t.y2 - t.y0) * s / 2;
  return t.oY + t.r * Math.sin(s <= 1 ? t.a0 + t.d01 * s : t.a1 + t.d12 * (s - 1));
}
function reference(x: number[], count: number, start: number, step: number, q = 1 / step): number[] {
  const n = x.length, out: number[] = [];
  const weight = (s: number) => Math.sin(Math.PI * (s * q + 1) / (2 * q + 2));
  for (let m = 0; m < count; m++) {
    const g = start + m * step;
    if (g < 0 || g > n - 1) { out.push(0); continue; }
    const k = Math.floor(g), t = g - k;
    if (t === 0 || n === 1) { out.push(x[k]!); continue; }
    let sum = 0, weights = 0;
    if (k >= 1 && k <= n - 2) { const w = weight(1 + t); sum += w * at(fit(x[k - 1]!, x[k]!, x[k + 1]!), 1 + t); weights += w; }
    if (k + 1 <= n - 2) { const w = weight(t); sum += w * at(fit(x[k]!, x[k + 1]!, x[k + 2]!), t); weights += w; }
    out.push(weights === 0 ? x[k]! + (x[k + 1]! - x[k]!) * t : sum / weights);
  }
  return out;
}
function read(x: number[], count: number, start: number, step: number, q?: number): number[] {
  dsp.sinWhisky.input.set(x);
  return Array.from(dsp.swRead(x.length, count, start, step, q).subarray(0, count));
}

test('reproduces the white paper\'s page 8 example ([3, 7, 9, 4, 6], zoom 3)', () => {
  const printed = [3, 4.157316, 5.213207, 6.162361, 7, 7.759608, 8.408535, 8.854186, 9, 7.977124, 6.5, 5.022877, 4, 4.014061, 4.369707, 5.045354, 6];
  const out = read([3, 7, 9, 4, 6], 17, 0, 0.25);
  for (let i = 0; i < printed.length; i++) assert.ok(Math.abs(out[i]! - printed[i]!) < 5e-6, `${i}: ${out[i]} against ${printed[i]}`);
});

test('reads arcs at equal angles, as the original: [0, 1, 0] gives sin 22.5°, 45°, 67.5°', () => {
  const out = read([0, 1, 0], 9, 0, 0.25);
  const expected = [0, Math.sin(Math.PI / 8), Math.SQRT1_2, Math.sin(3 * Math.PI / 8), 1, Math.sin(3 * Math.PI / 8), Math.SQRT1_2, Math.sin(Math.PI / 8), 0];
  for (let i = 0; i < 9; i++) assert.ok(Math.abs(out[i]! - expected[i]!) < 1e-6, `${i}: ${out[i]}`);
});

test('repairs the recovered source: lines stay straight, flat stays flat, two samples read linearly', () => {
  assert.deepEqual(read([2.5, 2.5, 2.5, 2.5], 13, 0, 0.25), new Array(13).fill(2.5));
  const ramp = read([1, 2, 3, 4], 13, 0, 0.25);
  for (let i = 0; i < 13; i++) assert.ok(Math.abs(ramp[i]! - (1 + i / 4)) < 1e-6, `${i}: ${ramp[i]}`);
  assert.deepEqual(read([1, 2], 5, 0, 0.25), [1, 1.25, 1.5, 1.75, 2]);
  assert.deepEqual(read([5], 3, -1, 1), [0, 5, 0]);
});

test('matches the double-precision reference at any rate, keeping every whole sample', () => {
  let seed = 12345;
  const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  const x = Array.from({ length: 300 }, (_, i) => 0.6 * Math.sin(i * 0.31) + 0.3 * Math.sin(i * 1.7) + 0.1 * random());
  for (const [start, step, q] of [[0, 1 / 3, 3], [0.25, 0.37, undefined], [2, 1.0003, undefined], [0, 1 / 7, 7]] as const) {
    const count = Math.floor((x.length - 1 - start) / step) + 1;
    const out = read(x, count, start, step, q), ref = reference(x, count, start, step, q);
    let worst = 0;
    for (let m = 0; m < count; m++) worst = Math.max(worst, Math.abs(out[m]! - ref[m]!));
    assert.ok(worst < 2e-6, `step ${step}: worst ${worst}`);
  }
  const whole = read(x, x.length, 0, 1);
  for (let i = 0; i < x.length; i++) assert.equal(whole[i], Math.fround(x[i]!));
});

test('chunked reads of a long signal equal one read of it', () => {
  const x = Float32Array.from({ length: 20_000 }, (_, i) => Math.sin(i * 0.05) * Math.cos(i * 0.0071));
  const long = dsp.sinWhiskyRead(x, 1 / 3);
  assert.equal(long.length, (x.length - 1) * 3 + 1);
  const piece = Array.from(x.subarray(9_000, 9_012));
  const direct = reference(piece, 25, 1, 1 / 3);
  for (let m = 0; m < 25; m++) assert.ok(Math.abs(long[9_001 * 3 + m]! - direct[m]!) < 2e-6, `${m}`);
});

test('the circle continued by one more angle, without trigonometry, equals the arc read at s = 3', () => {
  let seed = 99;
  const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) - 0.5;
  let worst = 0;
  for (let i = 0; i < 5000; i++) {
    const [a, b, c] = [random(), random(), random()];
    const t = fit(a, b, c);
    if (t.line) continue;
    const trig = t.oY + t.r * Math.sin(t.a1 + 2 * t.d12);
    worst = Math.max(worst, Math.abs(dsp.circleNext(a, b, c) - trig) / Math.max(1e-9, Math.abs(a - b) + Math.abs(b - c)));
  }
  assert.ok(worst < 1e-9, `worst relative difference ${worst}`);
  assert.equal(dsp.circleNext(1, 2, 3), 4);
  assert.equal(dsp.circleNext(0.5, 0.5, 0.5), 0.5);
  // A symmetric peak comes back down: [0, 1, 0] continues to −1 (the arc through 180°, 90°, 0°, −90°).
  assert.ok(Math.abs(dsp.circleNext(0, 1, 0) - -1) < 1e-12);
});

test('validates its arguments', () => {
  const max = dsp.sinWhisky.input.length;
  assert.throws(() => dsp.swRead(0, 1, 0, 1), RangeError);
  assert.throws(() => dsp.swRead(max + 1, 1, 0, 1), RangeError);
  assert.throws(() => dsp.swRead(4, dsp.sinWhisky.output.length + 1, 0, 1), RangeError);
  assert.throws(() => dsp.swRead(4, 4, 0, 0), RangeError);
  assert.throws(() => dsp.swRead(4, 4, Number.NaN, 1), RangeError);
  assert.throws(() => dsp.swRead(4, 4, 0, 1, 0), RangeError);
});

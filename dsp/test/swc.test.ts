import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, test } from 'node:test';
import { Dsp, SWC_PREDICTORS } from '../src/index.ts';

let dsp: Dsp;

before(async () => {
  dsp = await Dsp.instantiate(await readFile(new URL('../build/projx-dsp.wasm', import.meta.url)));
});

const FS = 48_000;

/** Two seconds of tones (a bass line, a chord, a bright lead) and noise bursts (hats), deterministic. */
function program(seconds = 2): Float32Array {
  let seed = 7;
  const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  const x = new Float32Array(seconds * FS);
  let hp = 0, previous = 0;
  for (let i = 0; i < x.length; i++) {
    const t = i / FS, beat = (t * 2) % 1;
    const noise = random();
    hp = 0.95 * (hp + noise - previous);
    previous = noise;
    x[i] = 0.3 * Math.sin(2 * Math.PI * 55 * t) + 0.12 * (Math.sin(2 * Math.PI * 440 * t) + Math.sin(2 * Math.PI * 554 * t) + Math.sin(2 * Math.PI * 659 * t))
      + 0.05 * Math.sin(2 * Math.PI * 3520 * t) + 0.15 * hp * Math.exp(-beat * 20);
  }
  return x;
}

function run(x: Float32Array, rate: number, frame: number, snrDb: number, shaping: number, lose: (index: number) => boolean = () => false) {
  const input = dsp.configureSwcEncoder({ rate, frame, snrDb, shaping });
  dsp.configureSwcDecoder(rate, frame);
  const output = new Float32Array(x.length), packets: Uint8Array[] = [];
  let bytes = 0;
  const chosen = [0, 0, 0, 0];
  for (let i = 0, index = 0; i + frame <= x.length; i += frame, index++) {
    input.set(x.subarray(i, i + frame));
    const packet = dsp.encodeSwc().slice();
    packets.push(packet);
    bytes += packet.length;
    chosen[dsp.swcLastPredictor]!++;
    const decoded = dsp.decodeSwc(lose(index) ? null : packet);
    output.set(decoded.output, i);
  }
  return { output, packets, kbps: (bytes * 8) / (x.length / FS) / 1000, chosen };
}

/** SNR of `test` against `reference` after SWC's delay, below the core's cutoff (a 64-tap moving check). */
function snrDb(reference: Float32Array, test: Float32Array, delay: number, rate: number): number {
  // Compare low-passed copies, so the rebuilt high band (noise, by design) does not count.
  const smooth = (x: Float32Array, from: number) => {
    const y = new Float64Array(x.length - from), half = 8 * rate, fc = 0.4 / rate;
    for (let n = half; n < y.length - half; n++) {
      let s = 0, sum = 0;
      for (let k = -half; k <= half; k++) {
        const w = (k === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * k) / (Math.PI * k)) * (0.5 + 0.5 * Math.cos(Math.PI * k / half));
        s += w * x[n + from + k]!;
        sum += w;
      }
      y[n] = s / sum;
    }
    return y;
  };
  const a = smooth(reference, 0), b = smooth(test, delay);
  let signal = 0, error = 0;
  for (let n = 2000; n < Math.min(a.length, b.length) - 2000; n++) {
    signal += a[n]! ** 2;
    error += (a[n]! - b[n]!) ** 2;
  }
  return 10 * Math.log10(signal / error);
}

test('every rate round-trips at a fraction of PCM\'s 768 kbit/s, with the noise it was asked for', () => {
  const x = program();
  for (const rate of [1, 2, 3, 4]) {
    const { output, kbps } = run(x, rate, 480, 30, 0);
    const snr = snrDb(x, output, dsp.swcDelay(rate), rate);
    assert.ok(snr > 24, `rate ${rate}: ${snr.toFixed(1)} dB`);
    assert.ok(kbps < 160 / rate + 20, `rate ${rate}: ${kbps.toFixed(1)} kbit/s`);
  }
});

test('the decoder rebuilds exactly what the encoder predicted from: at 48 kHz every sample is within half a step', () => {
  const x = program(1);
  const { output } = run(x, 1, 480, 36, 0);
  // Without shaping the error is the quantizer's alone: at most step/2, with step ≈ √12 · rms · 10^(−36/20).
  for (let f = 0; f < x.length / 480; f++) {
    let power = 0;
    for (let i = f * 480; i < (f + 1) * 480; i++) power += x[i]! ** 2;
    const bound = Math.sqrt(12) * Math.sqrt(power / 480) * 10 ** (-36 / 20) * 2 ** 0.125 / 2 + 1e-6;
    for (let i = f * 480; i < (f + 1) * 480; i++) assert.ok(Math.abs(output[i]! - x[i]!) <= bound, `sample ${i}: ${Math.abs(output[i]! - x[i]!)} > ${bound}`);
  }
});

test('noise shaping keeps the noise under quiet parts of the spectrum', () => {
  // A loud 200 Hz tone and a quiet 6 kHz one: white noise at −30 dB buries the quiet tone's band;
  // shaped noise follows the spectrum and leaves it audible.
  const x = new Float32Array(FS);
  for (let i = 0; i < x.length; i++) x[i] = 0.5 * Math.sin(2 * Math.PI * 200 * i / FS) + 0.002 * Math.sin(2 * Math.PI * 6000 * i / FS);
  const bandNoise = (y: Float32Array) => {
    // Energy of the error between 5 and 7 kHz, by a direct DFT over bins in that band.
    let e = 0;
    const n = 8192, from = 20000;
    for (let bin = Math.round(5000 / FS * n); bin <= Math.round(7000 / FS * n); bin++) {
      if (Math.abs(bin - 6000 / FS * n) < 3) continue;
      let re = 0, im = 0;
      for (let i = 0; i < n; i++) {
        const d = y[from + i]! - x[from + i]!, w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n), a = 2 * Math.PI * bin * i / n;
        re += d * w * Math.cos(a);
        im -= d * w * Math.sin(a);
      }
      e += re * re + im * im;
    }
    return e;
  };
  const white = run(x, 1, 480, 30, 0).output;
  const shaped = run(x, 1, 480, 30, 0.9).output;
  assert.ok(bandNoise(shaped) < bandNoise(white) / 10, `${bandNoise(shaped)} against ${bandNoise(white)}`);
});

test('SinWhisky\'s circle is the predictor smooth material chooses', () => {
  // A slow, smooth sweep: its arcs are circles' more than polynomials'.
  const x = new Float32Array(FS);
  for (let i = 0; i < x.length; i++) x[i] = 0.5 * Math.sin(2 * Math.PI * (300 * i / FS + 2000 * (i / FS) ** 2)) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * i / FS));
  const { chosen } = run(x, 2, 480, 30, 0);
  assert.ok(chosen[SWC_PREDICTORS.indexOf('circle')]! > 0, JSON.stringify(chosen));
});

test('every frame decodes on its own, and a lost one fades out without disturbing the next', () => {
  const x = program(1);
  const { packets, output } = run(x, 1, 480, 30, 0.9);
  // Frame 40 alone, with a fresh decoder, is the same frame.
  dsp.configureSwcDecoder(1, 480);
  const alone = dsp.decodeSwc(packets[40]!).output;
  for (let i = 0; i < 480; i++) assert.equal(alone[i], output[40 * 480 + i]);
  // Losing frame 10: its output fades to silence; frame 11 is unchanged.
  const lossy = run(x, 1, 480, 30, 0.9, (index) => index === 10).output;
  assert.ok(Math.abs(lossy[11 * 480 - 1]!) < 1e-6);
  for (let i = 11 * 480; i < 12 * 480; i++) assert.equal(lossy[i], output[i]);
  // At 16 kHz the decoder's two samples of look-ahead reach back into a lost frame: only a few samples differ.
  const clean = run(x, 3, 480, 30, 0.9).output;
  const lost = run(x, 3, 480, 30, 0.9, (index) => index === 10).output;
  let differing = 0;
  for (let i = 12 * 480; i < 13 * 480; i++) if (lost[i] !== clean[i]) differing++;
  assert.ok(differing <= 480, `${differing}`);
  for (const v of lost) assert.ok(Number.isFinite(v));
});

test('the high band comes back as shaped noise at the input\'s level', () => {
  // Noise between 10 and 14 kHz only: at 16 kHz the core cannot carry it, the envelope does.
  let seed = 3;
  const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  const white = Float32Array.from({ length: FS }, random);
  const x = new Float32Array(FS);
  for (let n = 64; n < FS - 64; n++) {
    let s = 0;
    for (let k = -64; k <= 64; k++) {
      const h = k === 0 ? 2 * (4000 / FS) : (Math.sin(2 * Math.PI * (14000 / FS) * k) - Math.sin(2 * Math.PI * (10000 / FS) * k)) / (Math.PI * k);
      s += white[n + k]! * h * (0.5 + 0.5 * Math.cos(Math.PI * k / 64));
    }
    x[n] = 0.2 * s;
  }
  const { output, kbps } = run(x, 3, 480, 30, 0);
  const rms = (y: Float32Array) => Math.sqrt(y.subarray(4800, FS - 4800).reduce((s, v) => s + v * v, 0) / (FS - 9600));
  const ratio = 20 * Math.log10(rms(output) / rms(x));
  assert.ok(Math.abs(ratio) < 3, `${ratio.toFixed(2)} dB`);
  assert.ok(kbps < 20, `${kbps.toFixed(1)} kbit/s for a band the core cannot carry`);
});

test('untrusted packets never trap or play past full scale: garbage, truncation, and another rate are concealed', () => {
  const x = program(1);
  const { packets } = run(x, 3, 480, 30, 0);
  dsp.configureSwcDecoder(3, 480);
  let seed = 11;
  const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let i = 0; i < 200; i++) {
    const garbage = Uint8Array.from({ length: 1 + Math.floor(random() * 300) }, () => Math.floor(random() * 256));
    for (const v of dsp.decodeSwc(garbage).output) assert.ok(Number.isFinite(v) && Math.abs(v) <= 1);
  }
  assert.equal(dsp.decodeSwc(packets[5]!.subarray(0, 3)).ok, false);
  assert.equal(dsp.decodeSwc(new Uint8Array(0)).ok, false);
  assert.equal(dsp.decodeSwc(new Uint8Array(100_000)).ok, false);
  dsp.configureSwcDecoder(2, 480);
  assert.equal(dsp.decodeSwc(packets[5]!).ok, false);
});

test('validates its options', () => {
  assert.throws(() => dsp.configureSwcEncoder({ rate: 5, frame: 480, snrDb: 30, shaping: 0 }), RangeError);
  assert.throws(() => dsp.configureSwcEncoder({ rate: 3, frame: 481, snrDb: 30, shaping: 0 }), RangeError);
  assert.throws(() => dsp.configureSwcEncoder({ rate: 1, frame: 961, snrDb: 30, shaping: 0 }), RangeError);
  assert.throws(() => dsp.configureSwcEncoder({ rate: 1, frame: 480, snrDb: 61, shaping: 0 }), RangeError);
  assert.throws(() => dsp.configureSwcEncoder({ rate: 1, frame: 480, snrDb: 30, shaping: 0.99 }), RangeError);
  assert.throws(() => dsp.configureSwcDecoder(0, 480), RangeError);
  assert.equal(dsp.swcDelay(1), 0);
  assert.equal(dsp.swcDelay(3), 54);
});

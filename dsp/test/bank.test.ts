import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, beforeEach, describe, test } from 'node:test';
import { Dsp } from '../src/index.ts';

const FS = 48_000, SLOT = 480, LATENCY = 784;
const EDGES = [120, 300, 800, 2_000, 5_000];
const CENTRES = [70, 190, 490, 1_265, 3_162, 9_000];
const NEUTRAL = [0, 0, 0, 0, 0, 0];
let dsp: Dsp;

before(async () => {
  dsp = await Dsp.instantiate(await readFile(new URL('../build/projx-dsp.wasm', import.meta.url)));
});
beforeEach(() => dsp.bandBankReset());

function run(signal: Float32Array, beforeSlot: (slot: number) => void = () => {}): Float32Array {
  const { input, output } = dsp.bandBank;
  const result = new Float32Array(signal.length);
  for (let at = 0; at + SLOT <= signal.length; at += SLOT) {
    beforeSlot(at / SLOT);
    input.set(signal.subarray(at, at + SLOT));
    dsp.bandBankProcess();
    result.set(output, at);
  }
  return result;
}

/** Zero-phase response of the filter's impulse at `frequency`: real and imaginary parts about its latency. */
function response(impulse: Float32Array, frequency: number): { re: number; im: number } {
  let re = 0, im = 0;
  for (let n = 0; n < impulse.length; n++) {
    const angle = (2 * Math.PI * frequency * (n - LATENCY)) / FS;
    re += impulse[n]! * Math.cos(angle);
    im -= impulse[n]! * Math.sin(angle);
  }
  return { re, im };
}

function impulseWith(gainsDb: (number | null)[], delaysNanos?: number[]): Float32Array {
  dsp.bandBankReset();
  dsp.bandBankRetarget(gainsDb, delaysNanos);
  const signal = new Float32Array(6 * SLOT);
  signal[0] = 1;
  return run(signal);
}

const db = (value: number) => 20 * Math.log10(Math.abs(value));

/** The contract's low-pass, written out: a sinc under a Bohman window, normalized. */
function lowPass(edge: number): number[] {
  const half = Math.min(LATENCY, Math.round((3 * FS) / edge));
  const taps = Array.from({ length: half + 1 }, (_, n) => {
    const x = n / (half + 1);
    return ((1 - x) * Math.cos(Math.PI * x) + Math.sin(Math.PI * x) / Math.PI)
      * (n === 0 ? (2 * edge) / FS : Math.sin((2 * Math.PI * edge * n) / FS) / (Math.PI * n));
  });
  const sum = taps.reduce((total, tap, n) => total + (n === 0 ? tap : 2 * tap), 0);
  return Array.from({ length: 2 * LATENCY + 1 }, (_, i) => (taps[Math.abs(i - LATENCY)] ?? 0) / sum);
}

describe('the speaker band filter (PROTOCOL §9.7)', () => {
  test('a neutral plan passes 16-bit samples bit for bit, 784 frames later', () => {
    assert.equal(dsp.bandBank.latencyFrames, LATENCY);
    dsp.bandBankRetarget(NEUTRAL);
    const signal = Float32Array.from({ length: 40 * SLOT }, (_, n) => ((n * 7919) % 65_536) - 32_768);
    const output = run(signal);
    for (let n = 0; n < output.length; n++) {
      assert.equal(Math.round(output[n]!) + 0, n < LATENCY ? 0 : signal[n - LATENCY], `frame ${n}`);
    };
  });

  test('matches a direct convolution with the written-out filters', () => {
    const gains = [-6, null, 0, -12.5, -24, -3];
    const lows = EDGES.map(lowPass);
    const linear = gains.map((gain) => (gain === null ? 0 : 10 ** (gain / 20)));
    const reference = Array.from({ length: 2 * LATENCY + 1 }, (_, n) => linear.reduce(
      (sum, gain, b) => sum + gain * ((b === 5 ? Number(n === LATENCY) : lows[b]![n]!) - (b === 0 ? 0 : lows[b - 1]![n]!)), 0,
    ));
    const actual = impulseWith(gains);
    for (let n = 0; n < reference.length; n++) assert.ok(Math.abs(actual[n]! - reference[n]!) < 1e-7, `tap ${n}`);
  });

  test('never amplifies any frequency, whatever the gains', () => {
    for (const gains of [NEUTRAL, [0, null, 0, null, 0, null], [null, 0, null, 0, null, 0], [-24, 0, -24, 0, -24, 0], [0, 0, null, 0, 0, 0]]) {
      const impulse = impulseWith(gains);
      for (let f = 10; f < 24_000; f *= 1.02) {
        const { re, im } = response(impulse, f);
        assert.ok(Math.hypot(re, im) <= 1 + 1e-5, `${gains} at ${f.toFixed(0)} Hz: ${db(Math.hypot(re, im))} dB`);
        assert.ok(re > -1e-5 && Math.abs(im) < 1e-6, `${gains} at ${f.toFixed(0)} Hz keeps the program's phase`);
      }
    }
  });

  test('a muted band falls below the −24 dB floor at its centre, and a lone cut is realized there', () => {
    for (const [band, centre] of CENTRES.entries()) {
      const muted = response(impulseWith(NEUTRAL.map((gain, b) => (b === band ? null : gain))), centre).re;
      assert.ok(db(muted) < -28, `band ${band} muted: ${db(muted)} dB`);
      const cut = response(impulseWith(NEUTRAL.map((gain, b) => (b === band ? -12 : gain))), centre).re;
      assert.ok(Math.abs(db(cut) + 12) < 1, `band ${band} cut 12 dB: ${db(cut)} dB`);
      const alone = response(impulseWith(NEUTRAL.map((_, b) => (b === band ? 0 : null))), centre).re;
      assert.ok(db(alone) > -0.4, `band ${band} alone: ${db(alone)} dB`);
    }
  });

  test('a band correction delays its band only', () => {
    const impulse = impulseWith(NEUTRAL, [0, 0, 0, 0, 0, 2_000_000]);
    const high = response(impulse, 9_000), low = response(impulse, 490);
    const phase = Math.atan2(high.im, high.re), expected = -2 * Math.PI * 9_000 * 0.002;
    assert.ok(Math.abs(Math.sin((phase - expected) / 2)) < 1e-3 && Math.abs(Math.hypot(high.re, high.im) - 1) < 2e-3);
    assert.ok(Math.abs(low.re - 1) < 2e-3 && Math.abs(low.im) < 2e-3);
  });

  test('a new plan ramps for one second without a jump, and the next waits for its end', () => {
    dsp.bandBankRetarget(NEUTRAL);
    const tone = Float32Array.from({ length: 320 * SLOT }, (_, n) => Math.sin((2 * Math.PI * 1_260 * n) / FS));
    const output = run(tone, (slot) => {
      if (slot === 50) dsp.bandBankRetarget([0, 0, 0, null, 0, 0]);
      if (slot === 80) dsp.bandBankRetarget([0, 0, 0, -20, 0, 0]);
      if (slot === 90) dsp.bandBankRetarget([0, 0, 0, -6, 0, 0]); // replaces the one that waits
    });
    const level = (slot: number) => {
      let sum = 0;
      for (let n = slot * SLOT; n < (slot + 5) * SLOT; n++) sum += output[n]! ** 2;
      return Math.sqrt((2 * sum) / (5 * SLOT));
    };
    assert.ok(Math.abs(level(40) - 1) < 1e-3);
    assert.ok(Math.abs(level(98) - 0.5) < 0.03, `half-way through the mute: ${level(98)}`);
    assert.ok(level(148) < 0.03, 'muted at the end of the first ramp, before the second starts');
    assert.ok(Math.abs(db(level(260)) + 6) < 0.2, `settled: ${db(level(260))} dB`);
    let step = 0;
    for (let n = 45 * SLOT; n < output.length; n++) step = Math.max(step, Math.abs(output[n]! - output[n - 1]!));
    assert.ok(step <= 2 * Math.sin((Math.PI * 1_260) / FS) + 1e-3, 'no step beyond the tone itself');
  });

  test('makes the vectors both phone cores run', async () => {
    const noise = noiseSource();
    for (const [step, operation, gains, delays, slots, samples] of await vectors('band-equalizer-vectors.tsv')) {
      if (operation === 'reset') dsp.bandBankReset();
      else if (operation === 'controls') {
        dsp.bandBankRetarget(gains!.split(',').map((gain) => (gain === 'null' ? null : Number(gain))), delays!.split(',').map(Number));
      } else {
        const { input, output } = dsp.bandBank;
        for (let slot = 0; slot < Number(slots); slot++) {
          for (let n = 0; n < SLOT; n++) input[n] = noise();
          dsp.bandBankProcess();
        }
        samples!.split(',').forEach((value, i) => assert.ok(Math.abs(output[[0, 119, 240, 479][i]!]! - Number(value)) < 0.002, `step ${step}`));
      }
    }
  });

  test('refuses controls no plan may carry', () => {
    assert.throws(() => dsp.bandBankRetarget([0.1, 0, 0, 0, 0, 0]), RangeError);
    assert.throws(() => dsp.bandBankRetarget(NEUTRAL, [0, 0, 0, 0, 0, 3_100_000]), RangeError);
    assert.throws(() => dsp.bandBankRetarget(NEUTRAL, [0, 0, 0, 0, 0, -100_000]), RangeError);
    assert.throws(() => dsp.bandBankRetarget([0, 0, 0]), RangeError);
  });
});

test('the resample kernel reads what the phones\' renderer plays in a first slot', async () => {
  const [first] = await vectors('program-renderer-vectors.tsv');
  const noise = noiseSource();
  // 64 frames of silence, then the slot, read from half a frame in at the content rate, fading in over a slot.
  const content = Float32Array.from({ length: 64 + SLOT }, (_, n) => (n < 64 ? 0 : noise()));
  const rate = Number(first![5]), count = Number(first![8]);
  const played = dsp.warp(content, rate, 64 + 0.5 * rate, count);
  first![10]!.split(',').forEach((value, i) => {
    const n = Math.floor((i * (count - 1)) / 3);
    assert.ok(Math.abs(played[n]! * (n / SLOT) - Number(value)) <= 0.51, `frame ${n}: ${played[n]! * (n / SLOT)} against ${value}`);
  });
});

/** The shared traces' input: 15 random bits a sample. */
function noiseSource(): () => number {
  let state = 1;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return (state >>> 17) - 16_384;
  };
}

async function vectors(name: string): Promise<string[][]> {
  const file = await readFile(new URL(`../../docs/${name}`, import.meta.url), 'utf8');
  return file.trimEnd().split('\n').slice(1).map((line) => line.split('\t'));
}

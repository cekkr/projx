import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Dsp } from 'projx-dsp';
import { sincRead } from '../src/experiments/codec-bench.ts';
import { alignment, buildTrace, fitFrameTimes, measurePlayback, RATE, SCENARIOS, type PlaybackScenario } from '../src/experiments/playback.ts';
import { gaussian, mulberry32 } from '../src/world/random.ts';

const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));

/** Smoothed noise: broadband enough to time, with nothing near Nyquist. */
function noise(count: number, seed: number): Float32Array {
  const normal = gaussian(mulberry32(seed));
  const white = Float64Array.from({ length: count + 4 }, () => 0.1 * normal());
  return Float32Array.from({ length: count }, (_, i) => (white[i]! + 2 * white[i + 1]! + 3 * white[i + 2]! + 2 * white[i + 3]! + white[i + 4]!) / 5);
}

const scenario: PlaybackScenario = {
  ...SCENARIOS.find(({ name }) => name === 'Festival')!, seconds: 6, outageS: [3, 3.3],
  plans: [{ atS: 0, delayMs: 300, gainsDb: [-6, 0, 0, -3, 0, null], mix: [0.8, 0.2] }],
};

test('a trace is seeded, ordered by the phone\'s clock, and carries program datagrams', () => {
  const packets = Array.from({ length: 600 }, (_, i) => (i % 256).toString(16).padStart(2, '0'));
  const { text, truth } = buildTrace(packets, 'head', scenario);
  assert.equal(buildTrace(packets, 'head', scenario).text, text);
  const lines = text.split('\n').map((line) => line.split('\t'));
  assert.deepEqual(lines[0], ['stream', '7', '0', 'head']);
  const times = lines.slice(1).map((fields) => Number(fields[1]));
  assert.ok(times.every((at, i) => Number.isSafeInteger(at) && (i === 0 || at >= times[i - 1]!)));

  const datagrams = lines.filter(([kind]) => kind === 'packet').map((fields) => Buffer.from(fields[3]!, 'hex'));
  const sequences = new Set(datagrams.map((datagram) => Number(datagram.readBigInt64BE(8))));
  assert.equal(sequences.size, packets.length - truth.lost);
  assert.ok(datagrams.length > sequences.size, 'some arrive twice');
  for (let s = 300; s < 330; s++) assert.ok(!sequences.has(s), 'nothing arrives in the outage');
  for (const datagram of datagrams) {
    const s = Number(datagram.readBigInt64BE(8));
    assert.equal(datagram.readUInt32BE(0), 0x50584101);
    assert.equal(datagram[32], s % 256);
    assert.equal(Number(datagram.readBigInt64BE(24)), truth.presentationNanos[s]);
  }
  assert.deepEqual([truth.faded[297], truth.faded[298], truth.faded[315], truth.faded[334]], [0, 1, 1, 0]);
});

test('playback is measured against the instant and level the plan asks for', () => {
  const count = scenario.seconds * RATE;
  const input = { left: noise(count, 1), right: noise(count, 2) };
  const { truth } = buildTrace(Array.from({ length: scenario.seconds * 100 }, () => '00'), '', { ...scenario, loss: 0 });
  // The reference itself, played 100 µs late and 1 dB down through a converter 200 ppm fast.
  const { input: slot, output } = dsp.bandBank;
  dsp.bandBankReset();
  dsp.bandBankRetarget(scenario.plans[0]!.gainsDb);
  const filtered = new Float64Array(count + 2 * 784);
  for (let at = 0; at + 480 <= filtered.length; at += 480) {
    for (let i = 0; i < 480; i++) slot[i] = 32_768 * (0.8 * (input.left[at + i] ?? 0) + 0.2 * (input.right[at + i] ?? 0));
    dsp.bandBankProcess();
    filtered.set(output, at);
  }
  const played = sincRead(filtered, count, 784, 1 / 1.0002).map((sample) => sample * 10 ** (-1 / 20));
  const first = truth.presentationNanos[0]! + 300e6 + 100_000;
  const windows = measurePlayback(dsp, input, scenario.plans, [], truth, played, (frame) => first + (frame * 1e9) / RATE / 1.0002);
  assert.ok(windows.length > 40, `${windows.length} windows`);
  assert.ok(!windows.some(({ atS }) => atS > 3.05 && atS < 3.3), 'the outage is not timed');
  for (const { atS, lateUs, correlation, levelDb } of windows) {
    assert.ok(Math.abs(lateUs - 100) < 1, `${atS} s: ${lateUs} µs`);
    assert.ok(correlation > 0.998 && Math.abs(levelDb + 1) < 0.02, `${atS} s: ${correlation}, ${levelDb} dB`);
  }
});

test('alignment finds a fraction of a sample either way', () => {
  const x = noise(9_800, 3);
  const expected = sincRead(x, 9_600, 100, 1);
  for (const lag of [-3.25, 0, 0.4, 41.7]) {
    assert.ok(Math.abs(alignment(expected, sincRead(x, 9_600, 100 - lag, 1)).lag - lag) < 0.02, `${lag}`);
  }
});

test('hardware buffer times give the converter\'s clock from their ends', () => {
  // Buffers of a converter 1,000 ppm fast, dated back from their ends at the nominal rate.
  const frameNanos = 1e9 / RATE / 1.001;
  const buffers = Array.from({ length: 50 }, (_, i) => ({ nanos: 5e9 + (i + 1) * 4_800 * frameNanos - 1e8, count: 4_800 }));
  const { nanosAt, driftPpm, worstUs } = fitFrameTimes(buffers);
  assert.ok(Math.abs(driftPpm - 1_000) < 0.01 && worstUs < 0.01, `${driftPpm} ppm, ${worstUs} µs`);
  assert.ok(Math.abs(nanosAt(0) - 5e9) < 10 && Math.abs(nanosAt(100_000) - 5e9 - 100_000 * frameNanos) < 10);
});

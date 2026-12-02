import assert from 'node:assert/strict';
import test from 'node:test';
import { DjSetDelay } from '../src/renderer/audio/dj-set-delay.ts';

function fixture() {
  const timing = new DjSetDelay(0);
  const curves: { values: Float32Array; start: number; duration: number }[] = [];
  const param = {
    maxValue: 0.5,
    setValueCurveAtTime(values: Float32Array, start: number, duration: number) {
      curves.push({ values, start, duration });
    },
  };
  return { timing, curves, param };
}

test('inverts the scheduled float curves through rising, queued falling and settled delays', () => {
  const { timing, param, curves } = fixture();
  const risingEnd = timing.rampTo(param, 0.3, 10);
  const fallingEnd = timing.rampTo(param, 0.025, 11);
  assert.equal(timing.rampTo(param, 0.025, 12), fallingEnd);
  assert.equal(curves.length, 2);
  assert.equal(curves[1]!.start, risingEnd);
  assert.equal(curves[1]!.values[0], curves[0]!.values.at(-1));
  assert.equal(timing.stampDelayNanos(10), 0n);
  for (const { values, start, duration } of curves) {
    for (const fraction of [0, 0.251, 0.5, 0.748, 1]) {
      const position = fraction * (values.length - 1);
      const index = Math.floor(position);
      const lo = values[index]!;
      const hi = values[index + 1] ?? lo;
      const delay = lo + (hi - lo) * (position - index);
      const inputS = start + duration * fraction - delay;
      assert.equal(timing.stampDelayNanos(inputS), BigInt(Math.round(delay * 1e9)));
    }
  }
  assert.equal(timing.stampDelayNanos(fallingEnd + 1), 25_000_000n);
});

test('retargeting a settled line protects program timestamps already ahead of rendering', () => {
  const { timing, param, curves } = fixture();
  const end = timing.rampTo(param, 0.5, 10);
  const input = end + 1;
  assert.equal(timing.stampDelayNanos(input), 500_000_000n);
  timing.rampTo(param, 0, input + 0.02);
  assert.equal(curves[1]!.start, input + 0.5);
  assert.equal(timing.stampDelayNanos(input + 0.0001), 500_000_000n);
});

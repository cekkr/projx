// The simulated devices' copy of DelayTransition / DelayTrajectory, against the vectors the Swift and
// Kotlin cores and the helper share (DelayTransitionTests, spatial.test.ts).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DelayTrajectory, DelayTransition } from '../src/party/trajectory.ts';

const MS = 1_000_000;
const DELAY_B = 28_851_143;

test('minimum durations match the cores', () => {
  assert.equal(DelayTransition.minimumDurationNanos(12 * MS), 22_500_000_000);
  assert.equal(DelayTransition.minimumDurationNanos(-12 * MS), 22_500_000_000);
  assert.equal(DelayTransition.minimumDurationNanos(3 * MS), 5_885_661_913);
  assert.equal(DelayTransition.minimumDurationNanos(1_000), 107_456_994);
  assert.equal(DelayTransition.minimumDurationNanos(0), 0);
});

test('the quintic ramp, its rounding, and its content rate match the cores', () => {
  const start = 1_000;
  const transition = new DelayTransition(start, 22_500_000_000, DELAY_B, DELAY_B - 12 * MS);
  assert.equal(transition.delayNanos(start), DELAY_B);
  assert.equal(transition.delayNanos(start + 5_625_000_000), 27_608_955);
  assert.equal(transition.delayNanos(start + 11_250_000_000), DELAY_B - 6 * MS);
  assert.equal(transition.delayNanos(transition.endNanos), DELAY_B - 12 * MS);
  assert.ok(Math.abs(transition.contentRate(start + 11_250_000_000) - 1.001) < 1e-12);
  assert.equal(transition.contentRate(transition.endNanos), 1);
});

test('a target arriving mid-ramp waits for the ramp to end', () => {
  const trajectory = new DelayTrajectory(0, 0);
  trajectory.retarget(12 * MS, 0);
  const firstEnd = trajectory.current.endNanos;
  trajectory.retarget(0, firstEnd / 2);
  assert.equal(trajectory.queued?.startNanos, firstEnd);
  assert.equal(trajectory.targetDelayNanos, 0);
  let previous = trajectory.delayNanos(0);
  for (let time = 45 * MS; time <= trajectory.queued!.endNanos + 45 * MS; time += 45 * MS) {
    const delay = trajectory.delayNanos(time);
    assert.ok(Math.abs(delay - previous) <= 45 * MS / 1_000 + 1, `jump at ${time}`);
    previous = delay;
  }
  assert.equal(trajectory.delayNanos(firstEnd), 12 * MS);
});

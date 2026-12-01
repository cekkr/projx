import assert from 'node:assert/strict';
import test from 'node:test';
import { captureOutputClock, ProgramOutputClock } from '../src/renderer/audio/output-clock.ts';

type Timestamp = ReturnType<Parameters<typeof captureOutputClock>[0]['getOutputTimestamp']>;

function fixture(timestamp: Timestamp = { contextTime: 0.125_000_001, performanceTime: 98 }) {
  let now = 100;
  let probes = 0;
  const offset = -95_000_000n;
  const network = [[1, 2], [0.25, 0.25], [0.5, 0.25], [1, 2], [2, 3]] as const;
  const context = { state: 'running', outputLatency: 0.034, getOutputTimestamp: () => timestamp };
  const probe = async () => {
    const [out, back] = network[probes++]!;
    const hostReceive = offset + BigInt(Math.round((now + out) * 1e6));
    now += out + back;
    return { hostReceive, hostSend: hostReceive };
  };
  return { context, probe, now: () => now, probes: () => probes };
}

test('maps the hardware stream position using the best local IPC sample', async () => {
  const { context, probe, now, probes } = fixture();
  assert.deepEqual(await captureOutputClock(context, probe, now), {
    contextNanos: 125_000_001n, referenceNanos: 3_000_000n, ipcUncertaintyNanos: 250_000n, outputLatencyS: 0.034,
  });
  assert.equal(probes(), 5);
});

test('rejects an output timestamp Chromium has not populated or has stopped updating', async () => {
  for (const timestamp of [{ contextTime: 0, performanceTime: 0 }, { contextTime: 1 }, { contextTime: 1, performanceTime: 3_000 }]) {
    const { context, probe, now } = fixture(timestamp);
    assert.equal(await captureOutputClock(context, probe, now), null);
  }
});

test('discards an exchange that outlives the running context or the measurement window', async () => {
  const { context, probe, now } = fixture();
  const interrupted = async () => {
    context.state = 'suspended';
    return probe();
  };
  assert.equal(await captureOutputClock(context, interrupted, now), null);
  assert.equal(await captureOutputClock(context, () => assert.fail('a suspended context must not probe'), now), null);
  context.state = 'running';
  let elapsed = 0;
  const delayed = async () => {
    elapsed += 1_001;
    return probe();
  };
  assert.equal(await captureOutputClock(context, delayed, () => now() + elapsed), null);
});

test('stamps the undelayed program grid with signed nanoseconds and preserves sequence gaps', () => {
  const anchor = {
    contextNanos: 125_000_001n, referenceNanos: 3_000_000n, ipcUncertaintyNanos: 250_000n, outputLatencyS: 0.034,
  };
  const clock = ProgramOutputClock.start(anchor)!;
  assert.equal(clock.referenceNanos(12), -2_000_001n);
  assert.equal(clock.referenceNanos(15), 27_999_999n);
  assert.equal(clock.referenceNanos(12.5), undefined);
  assert.equal(clock.referenceNanos(14), undefined);
  assert.equal(clock.referenceNanos(15), undefined);
  assert.equal(clock.referenceNanos(-1), undefined);
  assert.equal(clock.referenceNanos(Number.MAX_SAFE_INTEGER), undefined);
  const atLimit = ProgramOutputClock.start({ ...anchor, referenceNanos: (1n << 63n) - 1n })!;
  assert.equal(atLimit.referenceNanos(13), undefined);
});

const GRID_NANOS = 10_000_000n;
const REF_ORIGIN = 9_007_199_254_740_993n;

function programAnchor(sequence: number, driftPpm = 0n, noiseNanos = 0n) {
  const contextNanos = BigInt(sequence) * GRID_NANOS;
  return {
    contextNanos, referenceNanos: REF_ORIGIN + contextNanos + contextNanos * driftPpm / 1_000_000n + noiseNanos,
    ipcUncertaintyNanos: 100_000n, outputLatencyS: 0.034,
  };
}

test('tracks a fast or slow clock over 15 minutes without stepping the packet timeline', (t) => {
  const jitter = [0n, 60_000n, -120_000n, 80_000n];
  for (const driftPpm of [-220n, 175n]) {
    const clock = ProgramOutputClock.start(programAnchor(0, driftPpm))!;
    let last = REF_ORIGIN;
    let lastSequence = 0;
    let largestError = 0n;
    for (let sequence = 1; sequence <= 90_000; sequence++) {
      if (sequence % 200 === 0) {
        assert.ok(clock.refresh(programAnchor(sequence, driftPpm, jitter[(sequence / 200) % jitter.length]!)));
      }
      if (sequence % 137 === 0) continue; // An encoder overrun skips a grid position.
      const current = clock.referenceNanos(sequence);
      assert.notEqual(current, undefined);
      const nominalStep = BigInt(sequence - lastSequence) * GRID_NANOS;
      assert.ok(current! - last >= nominalStep * 999n / 1_000n && current! - last <= nominalStep * 1_001n / 1_000n);
      last = current!;
      lastSequence = sequence;
      if (sequence >= 3_000) {
        const error = current! - programAnchor(sequence, driftPpm).referenceNanos;
        const magnitude = error < 0n ? -error : error;
        if (magnitude > largestError) largestError = magnitude;
      }
    }
    assert.ok(largestError < 400_000n, `${driftPpm} ppm clock, worst tracking error ${largestError} ns`);
    t.diagnostic(`${driftPpm} ppm: worst absolute error after 30 s was ${largestError} ns`);
  }
});

test('rejects broken anchors and stops extrapolating beyond the last trusted observation', () => {
  const initial = programAnchor(0);
  const clock = ProgramOutputClock.start(initial)!;
  assert.equal(ProgramOutputClock.start({ ...initial, ipcUncertaintyNanos: 2_000_001n }), undefined);
  assert.equal(clock.refresh(initial), false);
  assert.equal(clock.refresh({ ...programAnchor(200), referenceNanos: initial.referenceNanos - 1n }), false);
  assert.equal(clock.refresh(programAnchor(200, 0n, 25_000_000n)), false);
  assert.equal(clock.refresh({ ...programAnchor(400), ipcUncertaintyNanos: 2_000_001n }), false);
  assert.equal(clock.referenceNanos(800), REF_ORIGIN + 8_000_000_000n);
  assert.equal(clock.referenceNanos(801), undefined);
  assert.equal(clock.refresh(programAnchor(600)), true);
  assert.equal(clock.refresh(programAnchor(500)), false);
  assert.equal(clock.referenceNanos(801), REF_ORIGIN + 8_010_000_000n);
});

test('does not track a sustained clock rate outside the correction range', () => {
  const clock = ProgramOutputClock.start(programAnchor(0))!;
  assert.equal(clock.refresh(programAnchor(200, 1_500n)), true);
  assert.equal(clock.refresh(programAnchor(400, 1_500n)), true);
  assert.equal(clock.refresh(programAnchor(600, 1_500n)), false);
  assert.equal(clock.refresh(programAnchor(800, 1_500n)), false);
  assert.equal(clock.referenceNanos(1_201), undefined);
});

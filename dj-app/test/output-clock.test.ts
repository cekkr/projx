import assert from 'node:assert/strict';
import test from 'node:test';
import { captureOutputClock, programReferenceNanos } from '../src/renderer/audio/output-clock.ts';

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
  const clock = {
    contextNanos: 125_000_001n, referenceNanos: 3_000_000n, ipcUncertaintyNanos: 250_000n, outputLatencyS: 0.034,
  };
  assert.equal(programReferenceNanos(12, clock), -2_000_001n);
  assert.equal(programReferenceNanos(15, clock), 27_999_999n);
  assert.equal(programReferenceNanos(12.5, clock), undefined);
  assert.equal(programReferenceNanos(-1, clock), undefined);
  assert.equal(programReferenceNanos(Number.MAX_SAFE_INTEGER, clock), undefined);
  assert.equal(programReferenceNanos(13, { ...clock, referenceNanos: (1n << 63n) - 1n }), undefined);
});

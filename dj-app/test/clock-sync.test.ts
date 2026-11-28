import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ClockSyncEstimator, measureClockSample } from '../src/shared/clock-sync.ts';

const vectors = readFileSync(new URL('../../docs/clock-sync-vectors.tsv', import.meta.url), 'utf8').trimEnd().split('\n').slice(1);

for (const vector of vectors) {
  const [name, clientSend, hostReceive, hostSend, clientReceive, offset, roundTrip] = vector.split('\t') as [string, string, string, string, string, string, string];
  test(`clock sample: ${name}`, () => {
    const sample = { clientSend: BigInt(clientSend), hostReceive: BigInt(hostReceive), hostSend: BigInt(hostSend), clientReceive: BigInt(clientReceive) };
    const estimator = new ClockSyncEstimator();
    if (offset === 'reject') {
      assert.equal(estimator.add(sample), false);
      assert.equal(estimator.estimate, undefined);
    } else {
      assert.equal(estimator.add(sample), true);
      assert.deepEqual(estimator.estimate, { offsetNanos: BigInt(offset), roundTripNanos: BigInt(roundTrip), uncertaintyNanos: BigInt(roundTrip) / 2n });
    }
  });
}

test('uses the earliest minimum round trip in the last 32 accepted exchanges', () => {
  const estimator = new ClockSyncEstimator();
  const sample = { clientSend: 0n, hostReceive: 10n, hostSend: 10n, clientReceive: 5n };
  const tied = { ...sample, hostReceive: 11n, hostSend: 11n };
  estimator.add(sample);
  for (let i = 0; i < 31; i++) estimator.add(tied);
  for (let i = 0; i < 32; i++) assert.equal(estimator.add({ ...sample, clientReceive: -1n }), false);
  assert.deepEqual(estimator.estimate, measureClockSample(sample));
  estimator.add(tied);
  assert.deepEqual(estimator.estimate, measureClockSample(tied));
  estimator.clear();
  assert.equal(estimator.estimate, undefined);
});

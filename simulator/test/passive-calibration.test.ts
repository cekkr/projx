import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Dsp } from 'projx-dsp';
import { captureRateRatio, type CaptureClockAnchor } from '../src/calibration/capture-clock.ts';
import { danceLoop } from '../src/experiments/codec-bench.ts';
import { runPassiveCalibration } from '../src/experiments/passive-calibration.ts';

test('capture clock shares native rate and rejection vectors', async () => {
  const vectors = await readFile(new URL('../../docs/capture-clock-vectors.tsv', import.meta.url), 'utf8');
  for (const line of vectors.trimEnd().split('\n').slice(1)) {
    const [label, sampleRate, expected, tolerance, trace] = line.split('\t');
    const anchors = trace!.split(';').map((tuple) => {
      const [frame, time, uncertainty] = tuple.split(',');
      return { frame: Number(frame), referenceNanos: BigInt(time!), uncertaintyNanos: BigInt(uncertainty!) };
    });
    const actual = captureRateRatio(anchors, Number(sampleRate));
    if (expected === 'reject') assert.equal(actual, undefined, label);
    else assert.ok(actual !== undefined && Math.abs(actual - Number(expected)) <= Number(tolerance), label);
  }
});

test('capture clock uses elapsed nanoseconds and rejects unreliable timestamps', () => {
  const origin = 9_000_000_000_000_000_000n;
  const anchors: CaptureClockAnchor[] = Array.from({ length: 5 }, (_, i) => ({
    frame: i * 48_015,
    referenceNanos: origin + BigInt(i) * 1_000_000_000n + (i % 2 ? 8_000n : -5_000n),
    uncertaintyNanos: 10_000n,
  }));
  const ratio = captureRateRatio(anchors, 48_000);
  assert.ok(ratio !== undefined && Math.abs(ratio - 48_015 / 48_000) < 5e-6);
  assert.ok(captureRateRatio(anchors.slice(0, 3), 48_000) !== undefined);
  assert.equal(captureRateRatio(anchors.slice(0, 2), 48_000), undefined);
  assert.equal(captureRateRatio(anchors.map((anchor) => ({ ...anchor, uncertaintyNanos: 750_000n })), 48_000), undefined);
  const discontinuous = anchors.map((anchor, i) => ({ ...anchor, frame: anchor.frame + (i > 2 ? 10 : 0) }));
  assert.equal(captureRateRatio(discontinuous, 48_000), undefined);
  const reversed = [anchors[0]!, anchors[2]!, anchors[1]!, ...anchors.slice(3)];
  assert.equal(captureRateRatio(reversed, 48_000), undefined);
});

test('passive program timing corrects both signs of clock drift on paired booth recordings', async () => {
  const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
  const [clean, drift, mixed, restricted] = runPassiveCalibration(dsp, danceLoop(10, 20261203), 20261203);
  assert.ok(clean!.receivers.every(({ clipped, uncorrected }) => clipped === 0 && uncorrected.arrival?.within1Ms));
  assert.ok(drift!.receivers.some(({ uncorrected }) => !uncorrected.arrival?.within1Ms));
  for (const trial of [drift!, mixed!, restricted!]) {
    assert.ok(trial.receivers.every(({ corrected }) => corrected?.arrival?.within1Ms), trial.name);
    for (const receiver of trial.receivers) {
      assert.ok(receiver.rateErrorPpm !== null && Math.abs(receiver.rateErrorPpm) < 20);
      assert.ok(receiver.corrected!.arrival!.errorMs! < receiver.uncorrected.arrival!.errorMs!);
      assert.equal(receiver.uncorrected.falseDetection, false);
      assert.equal(receiver.corrected!.falseDetection, false);
    }
  }
  assert.ok(mixed!.receivers.some(({ clipped }) => clipped > 0));
  assert.ok(restricted!.receivers.some(({ clipped }) => clipped > 0));
  for (const trial of [clean!, drift!, mixed!, restricted!]) {
    for (const { id, lowRate } of trial.receivers) {
      assert.equal(lowRate?.falseDetection, false, `${trial.name}, ${id}: silent control`);
      assert.ok(lowRate?.arrival?.within1Ms, `${trial.name}, ${id}: 6 kHz arrival`);
      assert.ok(lowRate.arrival.band < 4, `${trial.name}, ${id}: selected band retained by decimation`);
    }
  }
});

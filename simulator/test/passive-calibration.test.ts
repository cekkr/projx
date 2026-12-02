import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Dsp } from 'projx-dsp';
import { danceLoop } from '../src/experiments/codec-bench.ts';
import { runPassiveCalibration } from '../src/experiments/passive-calibration.ts';

test('passive program timing corrects both signs of clock drift on paired booth recordings', async () => {
  const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
  const [clean, drift, mixed, restricted] = runPassiveCalibration(dsp, danceLoop(10, 20261203), 20261203);
  assert.ok(clean!.receivers.every(({ clipped, uncorrected }) => clipped === 0 && uncorrected.arrival?.within1Ms));
  assert.ok(drift!.receivers.some(({ uncorrected }) => !uncorrected.arrival?.within1Ms));
  for (const trial of [drift!, mixed!, restricted!]) {
    assert.ok(trial.receivers.every(({ corrected }) => corrected.arrival?.within1Ms), trial.name);
    for (const receiver of trial.receivers) {
      assert.ok(receiver.corrected.arrival!.errorMs! < receiver.uncorrected.arrival!.errorMs!);
      assert.equal(receiver.uncorrected.falseDetection, false);
      assert.equal(receiver.corrected.falseDetection, false);
    }
  }
  assert.ok(mixed!.receivers.some(({ clipped }) => clipped > 0));
  assert.ok(restricted!.receivers.some(({ clipped }) => clipped > 0));
});

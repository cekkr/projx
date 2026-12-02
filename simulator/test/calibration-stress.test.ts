import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Dsp } from 'projx-dsp';
import { agreeOnArrival, runCalibrationStress } from '../src/experiments/calibration-stress.ts';

test('redundant acoustic evidence can repair a miss and rejects conflicting timestamps', () => {
  assert.equal(agreeOnArrival([null, null]), null);
  assert.equal(agreeOnArrival([null, 0.02]), 0.02);
  assert.ok(Math.abs(agreeOnArrival([0.02, 0.0206])! - 0.0203) < 1e-12);
  assert.equal(agreeOnArrival([0.02, 0.0211]), null);
});

test('rendered noise and overload stress both network routes and screen audible leakage', async () => {
  const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
  const [clean, mixed] = runCalibrationStress(dsp, 20261203, ['clean', 'mixed']);
  const first = clean!.policies.find((policy) => policy.name === 'acoustic baseline')!;
  const extended = clean!.policies.find((policy) => policy.name === 'either route + longer')!;
  assert.ok(first.candidates > 0);
  assert.ok(first.within1Ms > 0);
  assert.ok(extended.onAirMs > 2 * first.onAirMs);
  assert.ok(mixed!.speakerDrive > clean!.speakerDrive);
  assert.ok(mixed!.captures.first.clipped > clean!.captures.first.clipped);
  assert.ok(mixed!.captures.first.peakLeakageDbfs > -240);
  assert.equal(mixed!.captures.first.belowLeakageFloor, false);
  assert.ok(clean!.metadata[0]!.some((entry) => entry.internet && !entry.bluetooth));
  assert.ok(clean!.metadata[0]!.some((entry) => entry.bluetooth && !entry.internet));
  for (const run of [clean!, mixed!]) {
    const policy = (name: string) => run.policies.find((entry) => entry.name === name)!;
    const timely = run.metadata[0]!;
    const combined = policy('either route');
    assert.ok(timely.some((entry) => entry.bluetooth));
    assert.ok(timely.some((entry) => entry.internet));
    assert.ok(combined.candidates >= Math.max(policy('internet').candidates, policy('Bluetooth').candidates));
    assert.ok(combined.candidates <= timely.filter((entry) => entry.bluetooth || entry.internet).length);
    assert.ok(combined.candidates <= policy('acoustic baseline').candidates);
    assert.ok(policy('either route + retry').onAirMs <= first.onAirMs * 2 + 1e-9);
    assert.ok(policy('either route + confirmation').candidates <= combined.candidates);
    assert.ok(Object.values(run.captures).every((capture) => capture.noAnnounceDetections === 0));
  }
  assert.ok(mixed!.policies.every((policy) => policy.screenedPlans === 0));
});

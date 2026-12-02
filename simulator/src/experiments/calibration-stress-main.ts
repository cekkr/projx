import { readFile } from 'node:fs/promises';
import { Dsp } from 'projx-dsp';
import { runCalibrationStress, STRESS_CASES } from './calibration-stress.ts';

const args = new Set(process.argv.slice(2));
if ([...args].some((arg) => arg !== '--json')) throw new RangeError('supported option: --json');
const seeds = [20261202, 20261203, 20261204];
const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
const runs = seeds.flatMap((seed) => runCalibrationStress(dsp, seed));
if (args.has('--json')) {
  console.log(JSON.stringify({ seeds, runs }, null, 2));
} else {
  console.log(`Seeds ${seeds.join(', ')}. Each result uses four booth phones. All probe signals are rendered offline.\n`);
  console.log('| Disturbance | Policy | Candidates | Wrong arrivals | Planned within 1 ms / planned | Plans after leakage screen | Mean burst span per trial (ms) | Last probe end (ms, max) |');
  console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const kind of STRESS_CASES) {
    const subset = runs.filter((run) => run.kind === kind);
    const names = subset[0]!.policies.map((policy) => policy.name);
    for (const [index, name] of names.entries()) {
      const policies = subset.map((run) => run.policies[index]!);
      const sum = (field: 'candidates' | 'badArrivals' | 'within1Ms' | 'planned' | 'screenedPlans' | 'onAirMs') =>
        policies.reduce((total, policy) => total + policy[field], 0);
      const lastProbeEndMs = Math.max(...policies.map((policy) => policy.lastProbeEndMs));
      console.log(`| ${kind} | ${name} | ${sum('candidates')} | ${sum('badArrivals')} | ${sum('within1Ms')} / ${sum('planned')} | ${sum('screenedPlans')} | ${(sum('onAirMs') / subset.length).toFixed(1)} | ${lastProbeEndMs.toFixed(1)} |`);
    }
  }
  const captures = runs.flatMap((run) => Object.values(run.captures));
  const peak = Math.max(...captures.map((capture) => capture.peakLeakageDbfs));
  console.log(`\nNo-announce controls accepted ${captures.reduce((sum, capture) => sum + capture.noAnnounceDetections, 0)} candidates.`);
  console.log(`Peak below-20-kHz delta ${peak.toFixed(1)} dBFS over a 171 ms window. ${captures.filter((capture) => capture.belowLeakageFloor).length}/${captures.length} slot profiles passed the modeled leakage and clipping screen.`);
}

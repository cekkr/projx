// Local-only entry point for the joint optimization experiment.
import { readFile, writeFile } from 'node:fs/promises';
import { Dsp } from 'projx-dsp';
import { buildFestivalValidation, buildOptimizationExperiments } from '../results/optimization.ts';
const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
if (!process.argv.includes('--validation-only')) {
  const markdown = buildOptimizationExperiments(dsp, (message) => console.log(message));
  const target = new URL('../../OPTIMIZATION_EXPERIMENTS.md', import.meta.url);
  await writeFile(target, markdown);
  console.log(`Wrote ${target.pathname}`);
}
const validation = new URL('../../OPTIMIZATION_VALIDATION.md', import.meta.url);
await writeFile(validation, buildFestivalValidation((message) => console.log(message)));
console.log(`Wrote ${validation.pathname}`);

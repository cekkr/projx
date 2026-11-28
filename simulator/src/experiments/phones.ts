// The phone experiment (PHONE_EXPERIMENTS.md): what a phone's "Sound check" shows, measured in the seeded
// scenes. Writes the file next to this package; nothing leaves the machine.
//
//   npm run experiment:phones -w projx-simulator
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Dsp } from 'projx-dsp';
import { buildPhoneExperiments } from '../results/phones.ts';

const dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
const started = performance.now();
const markdown = buildPhoneExperiments(dsp);
const target = fileURLToPath(new URL('../../PHONE_EXPERIMENTS.md', import.meta.url));
await writeFile(target, `${markdown}\n`);
console.log(`wrote ${target} in ${Math.round((performance.now() - started) / 1000)} s`);

// The phone experiment (PHONE_EXPERIMENTS.md) writes the seeded report next to this package.
// With --music it prints the booth reconnect trial for a bounded local excerpt.
//
//   npm run experiment:phones -w projx-simulator
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Dsp } from 'projx-dsp';
import { buildPhoneExperiments, linkChurnSection } from '../results/phones.ts';
import { argument, localProgram } from './local-track.ts';

const dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
const started = performance.now();
if (process.argv.includes('--music')) {
  const music = argument('--music');
  if (!music) throw new Error('--music requires a local file');
  const program = await localProgram(dsp, music, Number(argument('--offset', '1200')), 10);
  console.log(linkChurnSection(dsp, program.pcm, program.title).join('\n'));
} else {
  const markdown = buildPhoneExperiments(dsp);
  const target = fileURLToPath(new URL('../../PHONE_EXPERIMENTS.md', import.meta.url));
  await writeFile(target, `${markdown}\n`);
  console.log(`wrote ${target} in ${Math.round((performance.now() - started) / 1000)} s`);
}

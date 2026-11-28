// `npm run results -w projx-simulator`: regenerates RESULTS.md from the seeded scenes. With `--check` it
// only reports whether the file is current (exit code 1 when it is not). Like src/main.ts, maps-main.ts and
// the experiment entry points, it owns process and file I/O; report.ts is pure.

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Dsp } from 'projx-dsp';
import { buildResults, RESULTS_COMMAND } from './report.ts';

const target = fileURLToPath(new URL('../../RESULTS.md', import.meta.url));
const dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
const text = `${buildResults(dsp)}\n`;
if (process.argv.includes('--check')) {
  const current = await readFile(target, 'utf8').catch(() => '');
  if (current !== text) {
    console.error(`RESULTS.md is out of date: run ${RESULTS_COMMAND}`);
    process.exit(1);
  }
  console.log('RESULTS.md is current');
} else {
  await writeFile(target, text);
  console.log(`Wrote ${target}`);
}

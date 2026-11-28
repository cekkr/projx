// RESULTS.md is generated (src/results/report.ts): the figures the handbooks quote must match the code.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Dsp } from 'projx-dsp';
import { buildResults, RESULTS_COMMAND } from '../src/results/report.ts';

test('RESULTS.md matches what the seeded scenes give now', async () => {
  const dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
  const recorded = await readFile(fileURLToPath(new URL('../RESULTS.md', import.meta.url)), 'utf8');
  assert.ok(recorded === `${buildResults(dsp)}\n`, `RESULTS.md is out of date: run ${RESULTS_COMMAND}`);
});

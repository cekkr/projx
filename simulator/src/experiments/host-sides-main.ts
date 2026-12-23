// npm run experiment:host-sides -w projx-simulator -- --music <file> [--offsets 1740,4260]
// Festival phones time the stage's two sides from a local stereo track (macOS decodes it), one worker per
// excerpt, at most three at a time. Prints Markdown tables. Nothing is kept or uploaded.

import { readFile } from 'node:fs/promises';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { Dsp } from 'projx-dsp';
import { markdownTable, quantile } from '../results/countryside.ts';
import { measureStageSides, plannedFromSides, SIDES_PROGRAM_S } from './host-sides.ts';
import { argument, localStereo } from './local-track.ts';

interface Row { timing: string[]; field: string[] }

const percent = (value: number) => `${(value * 100).toFixed(0)} %`;
const fieldRow = (name: string, { field, leaning, skewsMs }: ReturnType<typeof plannedFromSides>) => [
  name, `${leaning}`, percent(field.heard), percent(field.mirrored), percent(field.missing),
  field.medianImage.toFixed(3), `${quantile(skewsMs, 0.5).toFixed(2)} / ${quantile(skewsMs, 0.95).toFixed(2)}`,
];

if (isMainThread) {
  const music = argument('--music', process.env.SIM_MUSIC);
  if (!music) throw new Error('usage: npm run experiment:host-sides -w projx-simulator -- --music <file> [--offsets 1740,4260]');
  const offsets = argument('--offsets', '600,1740,2160,3000,4260,5100')!.split(',').map(Number);
  const rows: Row[] = [];
  let next = 0;
  const run = async () => {
    for (let job = next++; job < offsets.length; job = next++) {
      rows[job] = await new Promise<Row>((resolve, reject) => {
        const worker = new Worker(new URL(import.meta.url), { workerData: { music, offset: offsets[job] } });
        worker.once('message', resolve);
        worker.once('error', reject);
      });
    }
  };
  await Promise.all([run(), run(), run()]);
  console.log(markdownTable([
    'Excerpt (s)', 'Channel correlation', 'Phones that report', 'Difference error, median / p95 / worst (µs)', 'Within 3σ',
    'Each channel on its own: found, median / p95 (µs)', 'Reports with the stage silent / playing mono, of',
  ], rows.map((row) => row.timing)));
  console.log();
  console.log(markdownTable(['Times from', 'Phones leaning', 'Image heard', 'Mirrored', 'A channel missing', 'Median image', 'Channel offset error, median / p95 (ms)'],
    [fieldRow('Assumed (60 µs per side)', plannedFromSides()), ...rows.map((row) => row.field)]));
} else {
  const { music, offset } = workerData as { music: string; offset: number };
  const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
  const round = measureStageSides(dsp, await localStereo(dsp, music, offset, SIDES_PROGRAM_S));
  const { measurements } = round;
  const found = measurements.filter((entry) => entry.errorUs !== null);
  const sorted = (values: Array<number | null>) => values.filter((value) => value !== null).map(Math.abs).sort((a, b) => a - b);
  const errors = sorted(found.map((entry) => entry.errorUs));
  const separate = sorted(measurements.map((entry) => entry.separateErrorUs));
  parentPort!.postMessage({
    timing: [
      `${offset}`, round.similarity.toFixed(2), `${found.length} of ${measurements.length}`,
      `${quantile(errors, 0.5).toFixed(0)} / ${quantile(errors, 0.95).toFixed(0)} / ${errors.at(-1)?.toFixed(0) ?? '—'}`,
      `${found.filter((entry) => Math.abs(entry.errorUs!) <= 3 * entry.sigmaUs!).length} of ${found.length}`,
      `${separate.length}, ${quantile(separate, 0.5).toFixed(0)} / ${quantile(separate, 0.95).toFixed(0)}`,
      `${round.silentReports} / ${round.monoReports}, ${round.controls}`,
    ],
    field: fieldRow(`Measured at ${offset} s`, plannedFromSides(round.sides)),
  } satisfies Row);
}

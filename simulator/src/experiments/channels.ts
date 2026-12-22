// The channel experiment writes CHANNEL_EXPERIMENTS.md next to this package. Each scene and layout runs in its
// own worker, at most three at a time.
//
//   npm run experiment:channels -w projx-simulator

import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { channelReport, channelRows } from '../results/channels.ts';
import { countrysideScene } from '../world/countryside.ts';
import { festivalScene } from '../world/festival.ts';
import { plainScene } from '../world/plain.ts';

const CASES = [
  ['Festival', festivalScene, 12], ['Countryside', countrysideScene, 25], ['Plain', plainScene, 25],
] as const;
const LAYOUTS = ['stereo', 'surround'] as const;
type Rows = ReturnType<typeof channelRows>;

if (isMainThread) {
  const started = performance.now();
  const jobs = LAYOUTS.flatMap((layout) => CASES.map((_, index) => ({ layout, index })));
  const rows: Rows[] = [];
  let next = 0;
  const run = async () => {
    for (let job = next++; job < jobs.length; job = next++) {
      rows[job] = await new Promise<Rows>((resolve, reject) => {
        const worker = new Worker(new URL(import.meta.url), { workerData: jobs[job] });
        worker.once('message', resolve);
        worker.once('error', reject);
      });
    }
  };
  await Promise.all([run(), run(), run()]);
  const target = fileURLToPath(new URL('../../CHANNEL_EXPERIMENTS.md', import.meta.url));
  await writeFile(target, channelReport(rows));
  console.log(`wrote ${target} in ${Math.round((performance.now() - started) / 1000)} s`);
} else {
  const { layout, index } = workerData as { layout: (typeof LAYOUTS)[number]; index: number };
  const [name, scene, stepM] = CASES[index]!;
  parentPort!.postMessage(channelRows(name, scene(), layout, stepM));
}

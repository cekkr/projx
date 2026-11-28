// `npm run maps -w projx-simulator [-- --music <file> [--offset <s>] [--seconds <s>]]`: regenerates the
// reference maps in docs/graph (PNG and GIF) and their index, docs/graph/README.md, from the seeded
// scenes. With a local track, the countryside's microphones capture it (calibration/capture.ts): every
// phone times the PA from it and hears the plans. Owns the file I/O; maps.ts is pure.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Dsp } from 'projx-dsp';
import { argument, localProgram } from '../experiments/local-track.ts';
import { buildMaps, mapsIndex } from './maps.ts';

const target = fileURLToPath(new URL('../../../docs/graph/', import.meta.url));
const dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
const started = performance.now();
const music = argument('--music', process.env.SIM_MUSIC);
const program = music ? await localProgram(dsp, music, Number(argument('--offset', '1200')), Number(argument('--seconds', '15'))) : undefined;
if (program) console.log(`Countryside microphones capture ${program.title}`);
const images = buildMaps(dsp, program);
await mkdir(target, { recursive: true });
for (const image of images) {
  await writeFile(`${target}${image.file}`, image.bytes);
  console.log(`${image.file}  ${Math.round(image.bytes.length / 1024)} KB`);
}
await writeFile(`${target}README.md`, mapsIndex(images, program?.title));
console.log(`Wrote ${images.length} maps and README.md to ${target} in ${((performance.now() - started) / 1000).toFixed(1)} s`);

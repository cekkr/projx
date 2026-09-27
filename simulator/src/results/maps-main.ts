// `npm run maps -w appx-simulator`: regenerates the reference maps in docs/graph (PNG and GIF) and
// their index, docs/graph/README.md, from the seeded scenes. Owns the file I/O; maps.ts is pure.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Dsp } from 'appx-dsp';
import { buildMaps, mapsIndex } from './maps.ts';

const target = fileURLToPath(new URL('../../../docs/graph/', import.meta.url));
const dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('appx-dsp/appx-dsp.wasm'))));
const started = performance.now();
const images = buildMaps(dsp);
await mkdir(target, { recursive: true });
for (const image of images) {
  await writeFile(`${target}${image.file}`, image.bytes);
  console.log(`${image.file}  ${Math.round(image.bytes.length / 1024)} KB`);
}
await writeFile(`${target}README.md`, mapsIndex(images));
console.log(`Wrote ${images.length} maps and README.md to ${target} in ${((performance.now() - started) / 1000).toFixed(1)} s`);

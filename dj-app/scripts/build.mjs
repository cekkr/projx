// Bundles the Electron main process, preload, renderer and AudioWorklet with esbuild into dist/,
// and copies static renderer files plus the projx-dsp WebAssembly module.
// Run `npm run build` for development. Packaging passes a fresh staging directory as the output.

import { build } from 'esbuild';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const stagingOutput = process.argv[2];
const destination = stagingOutput ? resolve(stagingOutput) : resolve(root, 'dist');
const common = { absWorkingDir: root, bundle: true, sourcemap: 'linked', target: 'esnext', logLevel: 'warning' };

if (stagingOutput) {
  await mkdir(destination);
} else {
  await rm(destination, { recursive: true, force: true });
}
await mkdir(`${destination}/renderer`, { recursive: true });

await Promise.all([
  build({
    ...common,
    entryPoints: ['src/main/main.ts'],
    outfile: `${destination}/main.cjs`,
    platform: 'node',
    format: 'cjs',
    // ws optionally requires these native add-ons inside try/catch; keep them out of the bundle.
    external: ['electron', 'bufferutil', 'utf-8-validate'],
  }),
  build({
    ...common,
    entryPoints: [fileURLToPath(import.meta.resolve('projx-node-helper/planner-worker'))],
    outfile: `${destination}/planner-worker.cjs`,
    platform: 'node',
    format: 'cjs',
  }),
  build({
    ...common,
    entryPoints: ['src/preload/preload.ts'],
    outfile: `${destination}/preload.cjs`,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
  }),
  build({ ...common, entryPoints: ['src/renderer/main.ts'], outfile: `${destination}/renderer/main.js`, platform: 'browser', format: 'esm' }),
  build({
    ...common,
    entryPoints: ['src/renderer/audio/analyzer-worklet.ts'],
    outfile: `${destination}/renderer/analyzer-worklet.js`,
    platform: 'browser',
    format: 'esm',
  }),
  build({
    ...common,
    entryPoints: ['src/renderer/audio/program-encoder-worker.ts'],
    outfile: `${destination}/renderer/program-encoder-worker.js`,
    platform: 'browser',
    format: 'esm',
  }),
]);

await Promise.all([
  copyFile(`${root}/src/renderer/index.html`, `${destination}/renderer/index.html`),
  copyFile(`${root}/src/renderer/styles.css`, `${destination}/renderer/styles.css`),
  copyFile(fileURLToPath(import.meta.resolve('projx-mobile-ui/www/css/network-graph.css')), `${destination}/renderer/network-graph.css`),
  copyFile(fileURLToPath(import.meta.resolve('projx-mobile-ui/www/js/vendor/graph-LICENSE.txt')), `${destination}/renderer/graph-LICENSE.txt`),
  copyFile(fileURLToPath(import.meta.resolve('projx-mobile-ui/www/js/vendor/logger-LICENSE.txt')), `${destination}/renderer/logger-LICENSE.txt`),
  copyFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm')), `${destination}/renderer/projx-dsp.wasm`),
]);

console.log(stagingOutput ? 'dj-app: built staged app resources' : 'dj-app: built dist/');

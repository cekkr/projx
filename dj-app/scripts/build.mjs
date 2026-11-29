// Bundles the Electron main process, preload, renderer and AudioWorklet with esbuild into dist/,
// and copies static renderer files plus the projx-dsp WebAssembly module.
// Run `npm run build` (which first builds projx-dsp) rather than this script directly.

import { build } from 'esbuild';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const common = { absWorkingDir: root, bundle: true, sourcemap: 'linked', target: 'esnext', logLevel: 'warning' };

await rm(`${root}/dist`, { recursive: true, force: true });
await mkdir(`${root}/dist/renderer`, { recursive: true });

await Promise.all([
  build({
    ...common,
    entryPoints: ['src/main/main.ts'],
    outfile: 'dist/main.cjs',
    platform: 'node',
    format: 'cjs',
    // ws optionally requires these native add-ons inside try/catch; keep them out of the bundle.
    external: ['electron', 'bufferutil', 'utf-8-validate'],
  }),
  build({
    ...common,
    entryPoints: ['src/preload/preload.ts'],
    outfile: 'dist/preload.cjs',
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
  }),
  build({ ...common, entryPoints: ['src/renderer/main.ts'], outfile: 'dist/renderer/main.js', platform: 'browser', format: 'esm' }),
  build({
    ...common,
    entryPoints: ['src/renderer/audio/analyzer-worklet.ts'],
    outfile: 'dist/renderer/analyzer-worklet.js',
    platform: 'browser',
    format: 'esm',
  }),
  build({
    ...common,
    entryPoints: ['src/renderer/audio/program-encoder-worker.ts'],
    outfile: 'dist/renderer/program-encoder-worker.js',
    platform: 'browser',
    format: 'esm',
  }),
]);

await Promise.all([
  copyFile(`${root}/src/renderer/index.html`, `${root}/dist/renderer/index.html`),
  copyFile(`${root}/src/renderer/styles.css`, `${root}/dist/renderer/styles.css`),
  copyFile(fileURLToPath(import.meta.resolve('projx-mobile-ui/www/css/network-graph.css')), `${root}/dist/renderer/network-graph.css`),
  copyFile(fileURLToPath(import.meta.resolve('projx-mobile-ui/www/js/vendor/graph-LICENSE.txt')), `${root}/dist/renderer/graph-LICENSE.txt`),
  copyFile(fileURLToPath(import.meta.resolve('projx-mobile-ui/www/js/vendor/logger-LICENSE.txt')), `${root}/dist/renderer/logger-LICENSE.txt`),
  copyFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm')), `${root}/dist/renderer/projx-dsp.wasm`),
]);

console.log('dj-app: built dist/');

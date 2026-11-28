import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mimeType, resolveAppFile, SECURITY_HEADERS } from '../src/main/app-files.ts';

const root = '/opt/projx/renderer';

test('maps app://dj URLs to files under the renderer root', () => {
  assert.equal(resolveAppFile(root, 'app://dj/'), '/opt/projx/renderer/index.html');
  assert.equal(resolveAppFile(root, 'app://dj/index.html'), '/opt/projx/renderer/index.html');
  assert.equal(resolveAppFile(root, 'app://dj/main.js?x=1#y'), '/opt/projx/renderer/main.js');
});

test('rejects other hosts, schemes and traversal', () => {
  for (const url of ['app://other/index.html', 'file:///etc/passwd', 'https://dj/index.html', 'app://dj/..%2fmain.cjs', 'app://dj/%2e%2e%2f%2e%2e%2fetc/passwd', 'not a url']) {
    assert.equal(resolveAppFile(root, url), null, url);
  }
  // The URL parser itself collapses dot segments, so this stays inside the root (and simply 404s).
  assert.equal(resolveAppFile(root, 'app://dj/%2e%2e/%2e%2e/etc/passwd'), '/opt/projx/renderer/etc/passwd');
});

test('serves WebAssembly and scripts with correct types', () => {
  assert.equal(mimeType('/x/projx-dsp.wasm'), 'application/wasm');
  assert.equal(mimeType('/x/main.js'), 'text/javascript; charset=utf-8');
  assert.equal(mimeType('/x/unknown.bin'), 'application/octet-stream');
});

test('security headers isolate the page and allow only WebAssembly compilation', () => {
  assert.equal(SECURITY_HEADERS['cross-origin-opener-policy'], 'same-origin');
  assert.equal(SECURITY_HEADERS['cross-origin-embedder-policy'], 'require-corp');
  assert.match(SECURITY_HEADERS['content-security-policy'] ?? '', /script-src 'self' 'wasm-unsafe-eval';/);
  assert.doesNotMatch(SECURITY_HEADERS['content-security-policy'] ?? '', /unsafe-inline|'unsafe-eval'/);
});

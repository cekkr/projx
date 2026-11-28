import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BridgeError, createBridge, unwrapResponse } from '../www/js/bridge.js';

describe('unwrapResponse', () => {
  test('returns the result of a success envelope', () => {
    assert.deepEqual(unwrapResponse({ ok: true, result: { a: 1 } }), { a: 1 });
  });

  test('throws the error of a failure envelope', () => {
    assert.throws(
      () => unwrapResponse({ ok: false, error: { code: 'invalid_params', message: 'bad' } }),
      (error) => error instanceof BridgeError && error.code === 'invalid_params' && error.message === 'bad',
    );
  });

  test('rejects malformed envelopes', () => {
    for (const response of [null, undefined, 'x', {}, { ok: true }, { ok: false }, { ok: true, result: 3 }]) {
      assert.throws(() => unwrapResponse(response), (error) => error.code === 'invalid_response');
    }
  });
});

describe('createBridge', () => {
  test('browser environment rejects with bridge_unavailable', async () => {
    const bridge = createBridge({});
    assert.equal(bridge.platform, 'browser');
    await assert.rejects(bridge.call('app.info'), (error) => error.code === 'bridge_unavailable');
  });

  test('iOS sends { method, params } and unwraps the reply', async () => {
    const sent = [];
    const env = {
      webkit: {
        messageHandlers: {
          projx: {
            async postMessage(message) {
              sent.push(message);
              return { ok: true, result: { platform: 'ios' } };
            },
          },
        },
      },
    };
    const bridge = createBridge(env);
    assert.equal(bridge.platform, 'ios');
    assert.deepEqual(await bridge.call('app.info'), { platform: 'ios' });
    assert.deepEqual(sent, [{ method: 'app.info', params: {} }]);
  });

  test('iOS handler rejection becomes invalid_response', async () => {
    const env = { webkit: { messageHandlers: { projx: { postMessage: async () => { throw new Error('boom'); } } } } };
    await assert.rejects(createBridge(env).call('app.info'), (error) => error.code === 'invalid_response');
  });

  test('Android correlates out-of-order replies by id', async () => {
    const port = { sent: [], postMessage(json) { this.sent.push(JSON.parse(json)); } };
    const bridge = createBridge({ ProjXNative: port });
    assert.equal(bridge.platform, 'android');

    const first = bridge.call('a', { n: 1 });
    const second = bridge.call('b');
    assert.deepEqual(port.sent, [
      { id: 1, method: 'a', params: { n: 1 } },
      { id: 2, method: 'b', params: {} },
    ]);

    port.onmessage({ data: JSON.stringify({ id: 2, ok: true, result: { which: 'b' } }) });
    port.onmessage({ data: JSON.stringify({ id: 1, ok: false, error: { code: 'unknown_method', message: 'a' } }) });

    assert.deepEqual(await second, { which: 'b' });
    await assert.rejects(first, (error) => error.code === 'unknown_method');
  });

  test('Android ignores unparseable and unknown replies, then times out', async () => {
    const port = { postMessage() {} };
    const bridge = createBridge({ ProjXNative: port }, { timeoutMs: 20 });
    const call = bridge.call('slow');
    port.onmessage({ data: 'not json' });
    port.onmessage({ data: JSON.stringify({ id: 99, ok: true, result: {} }) });
    await assert.rejects(call, (error) => error.code === 'timeout');
  });
});

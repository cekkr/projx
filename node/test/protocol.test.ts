import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { encode, isSessionCode, MAX_NAME_LENGTH, parseClientMessage, PROTOCOL_VERSION } from '../src/protocol.ts';

const frame = (message: Record<string, unknown>) => JSON.stringify({ v: PROTOCOL_VERSION, ...message });

describe('parseClientMessage', () => {
  test('accepts every client message type', () => {
    assert.deepEqual(parseClientMessage(frame({ type: 'session.create', name: ' DJ ' })), {
      ok: true,
      message: { type: 'session.create', name: 'DJ' },
    });
    assert.deepEqual(parseClientMessage(frame({ type: 'session.join', sessionCode: 'abc234' })), {
      ok: true,
      message: { type: 'session.join', sessionCode: 'ABC234', name: '' },
    });
    assert.deepEqual(parseClientMessage(frame({ type: 'session.leave' })), { ok: true, message: { type: 'session.leave' } });
    assert.deepEqual(parseClientMessage(frame({ type: 'clock.probe', t0: 42 })), {
      ok: true,
      message: { type: 'clock.probe', t0: 42 },
    });
    assert.deepEqual(parseClientMessage(frame({ type: 'relay', to: 'all', payload: { a: 1 } })), {
      ok: true,
      message: { type: 'relay', to: 'all', payload: { a: 1 } },
    });
  });

  test('rejects malformed frames', () => {
    const cases: Array<[string, string]> = [
      ['not json', 'bad_message'],
      ['[]', 'bad_message'],
      [JSON.stringify({ type: 'session.leave' }), 'unsupported_version'],
      [JSON.stringify({ v: 1, type: 'session.leave' }), 'unsupported_version'],
      [frame({ type: 'nope' }), 'bad_message'],
      [frame({ type: 'session.create', name: 7 }), 'bad_message'],
      [frame({ type: 'session.create', name: 'x'.repeat(MAX_NAME_LENGTH + 1) }), 'bad_message'],
      [frame({ type: 'session.join', sessionCode: 'ABC10O' }), 'bad_message'],
      [frame({ type: 'session.join' }), 'bad_message'],
      [frame({ type: 'clock.probe', t0: 1.5 }), 'bad_message'],
      [frame({ type: 'clock.probe', t0: '1' }), 'bad_message'],
      [frame({ type: 'relay', to: '', payload: {} }), 'bad_message'],
      [frame({ type: 'relay', to: 'host', payload: [1] }), 'bad_message'],
    ];
    for (const [text, code] of cases) {
      const result = parseClientMessage(text);
      assert.equal(result.ok, false, text);
      assert.equal(!result.ok && result.code, code, text);
    }
  });
});

test('encode stamps the protocol version', () => {
  assert.deepEqual(JSON.parse(encode({ type: 'session.left', sessionCode: 'ABC234' })), {
    v: PROTOCOL_VERSION,
    type: 'session.left',
    sessionCode: 'ABC234',
  });
});

test('isSessionCode excludes ambiguous characters', () => {
  assert.equal(isSessionCode('ABC234'), true);
  for (const code of ['ABC23', 'ABC2345', 'ABC23O', 'ABC231', 'abc234']) {
    assert.equal(isSessionCode(code), false, code);
  }
});

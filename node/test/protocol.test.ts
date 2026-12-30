import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { encode, isSessionCode, MAX_NAME_LENGTH, parseClientMessage, PROTOCOL_VERSION } from '../src/protocol.ts';

const frame = (message: Record<string, unknown>) => JSON.stringify({ v: PROTOCOL_VERSION, ...message });
const report = {
  delayWindow: { minNanos: 0, maxNanos: 1_000_000_000 },
  bands: [false, true, true, true, true, true],
  maxBandSpreadNanos: 0,
  observations: [{ peerId: 'p1', band: 2, propagationNanos: 29_714_566, sigmaNanos: 40_000, ageNanos: 1_000, relevance: 0.5 }],
};
const plan = { version: 1, delayNanos: 28_851_143, bandGainDb: [null, 0, 0, 0, 0, 0], bandDelayNanos: [0, 0, 0, 0, 0, 0] };

describe('parseClientMessage', () => {
  test('accepts every client message type', () => {
    assert.deepEqual(parseClientMessage(frame({ type: 'session.create', name: ' DJ ' })), {
      ok: true,
      message: { type: 'session.create', name: 'DJ', planner: 'helper' },
    });
    assert.deepEqual(parseClientMessage(frame({ type: 'session.create', planner: 'host' })), {
      ok: true,
      message: { type: 'session.create', name: '', planner: 'host' },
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
    assert.deepEqual(parseClientMessage(frame({ type: 'acoustic.report', ...report })), {
      ok: true,
      message: { type: 'acoustic.report', ...report },
    });
    assert.deepEqual(parseClientMessage(frame({ type: 'acoustic.ack', version: 2, accepted: false, reason: 'stale_version' })), {
      ok: true,
      message: { type: 'acoustic.ack', version: 2, accepted: false, reason: 'stale_version' },
    });
    assert.deepEqual(parseClientMessage(frame({ type: 'acoustic.plan', to: 'p1', ...plan })), {
      ok: true,
      message: { type: 'acoustic.plan', to: 'p1', ...plan },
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
      [frame({ type: 'session.create', planner: 'cloud' }), 'bad_message'],
      [frame({ type: 'acoustic.report', ...report, bands: [true] }), 'bad_message'],
      [frame({ type: 'acoustic.ack', version: 0, accepted: true }), 'bad_message'],
      [frame({ type: 'acoustic.plan', ...plan }), 'bad_message'],
      [frame({ type: 'acoustic.plan', to: 'p1', ...plan, bandGainDb: [0] }), 'bad_message'],
    ];
    for (const [text, code] of cases) {
      const result = parseClientMessage(text);
      assert.equal(result.ok, false, text);
      assert.equal(!result.ok && result.code, code, text);
    }
  });

  test('validates the shared program stream announcements and strips unknown fields', () => {
    const vectors = readFileSync(new URL('../../docs/program-stream-vectors.tsv', import.meta.url), 'utf8');
    for (const row of vectors.trimEnd().split('\n').slice(1)) {
      const [name, epoch, firstSequence, opusHead, expected, , layout, paLatency] = row.split('\t');
      const stream = {
        type: 'program.stream', epoch: Number(epoch), firstSequence, opusHead, ...(layout === '-' ? {} : { layout }),
        ...(paLatency === '-' ? {} : { paLatencyNanos: paLatency === 'text' ? paLatency : Number(paLatency) }),
      };
      const result = parseClientMessage(frame({ ...stream, extra: true }));
      if (expected === 'accept') {
        assert.deepEqual(result, { ok: true, message: stream }, name);
        assert.equal(parseClientMessage(frame({ ...stream, firstSequence: 0 })).ok, false);
        assert.equal(parseClientMessage(frame({ ...stream, epoch: true })).ok, false);
      } else {
        assert.equal(result.ok, false, name);
      }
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

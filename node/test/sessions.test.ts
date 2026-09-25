import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isSessionCode } from '../src/protocol.ts';
import { randomSessionCode, SessionRegistry } from '../src/sessions.ts';

const limits = { maxSessions: 2, maxPeersPerSession: 3 };

function sequence(...codes: string[]): () => string {
  let index = 0;
  return () => codes[Math.min(index++, codes.length - 1)] ?? '';
}

test('create makes the creator host and first member', () => {
  const registry = new SessionRegistry(limits, sequence('AAAAAA'));
  const result = registry.create('h1', 'DJ');
  assert.ok(result.ok);
  assert.equal(result.session.code, 'AAAAAA');
  assert.equal(result.session.hostPeerId, 'h1');
  assert.deepEqual([...result.session.members.values()], [{ peerId: 'h1', role: 'host', name: 'DJ' }]);
  assert.equal(registry.sessionOf('h1'), result.session);
});

test('join adds speakers until the session is full', () => {
  const registry = new SessionRegistry(limits, sequence('AAAAAA'));
  registry.create('h1', '');
  assert.ok(registry.join('AAAAAA', 's1', '').ok);
  assert.ok(registry.join('AAAAAA', 's2', '').ok);
  const full = registry.join('AAAAAA', 's3', '');
  assert.equal(!full.ok && full.code, 'session_full');
});

test('join and create reject unknown sessions and peers already in a session', () => {
  const registry = new SessionRegistry(limits, sequence('AAAAAA', 'BBBBBB'));
  registry.create('h1', '');
  const missing = registry.join('ZZZZZZ', 's1', '');
  assert.equal(!missing.ok && missing.code, 'session_not_found');
  const again = registry.create('h1', '');
  assert.equal(!again.ok && again.code, 'already_in_session');
  registry.join('AAAAAA', 's1', '');
  const twice = registry.join('AAAAAA', 's1', '');
  assert.equal(!twice.ok && twice.code, 'already_in_session');
});

test('create retries colliding codes and enforces the session limit', () => {
  const registry = new SessionRegistry(limits, sequence('AAAAAA', 'AAAAAA', 'BBBBBB', 'CCCCCC'));
  registry.create('h1', '');
  const second = registry.create('h2', '');
  assert.ok(second.ok);
  assert.equal(second.session.code, 'BBBBBB');
  const third = registry.create('h3', '');
  assert.equal(!third.ok && third.code, 'server_full');
});

test('speaker leave keeps the session; host leave closes it for everyone', () => {
  const registry = new SessionRegistry(limits, sequence('AAAAAA'));
  registry.create('h1', '');
  registry.join('AAAAAA', 's1', '');
  registry.join('AAAAAA', 's2', '');

  const speakerLeft = registry.leave('s1');
  assert.equal(speakerLeft?.closed, false);
  assert.deepEqual([...(speakerLeft?.session.members.keys() ?? [])], ['h1', 's2']);

  const hostLeft = registry.leave('h1');
  assert.equal(hostLeft?.closed, true);
  assert.equal(registry.sessionCount, 0);
  assert.equal(registry.sessionOf('s2'), undefined);
  assert.equal(registry.leave('s2'), undefined);
});

test('randomSessionCode produces valid codes', () => {
  for (let i = 0; i < 200; i++) {
    assert.ok(isSessionCode(randomSessionCode()));
  }
});

test('list returns detached snapshots with the host first', () => {
  const registry = new SessionRegistry(limits, sequence('AAAAAA', 'BBBBBB'));
  registry.create('h1', 'DJ');
  registry.join('AAAAAA', 's1', 'Hill');
  registry.create('h2', '', 'helper');
  const snapshot = registry.list();
  assert.deepEqual(snapshot, [
    { code: 'AAAAAA', hostPeerId: 'h1', planner: 'host', members: [{ peerId: 'h1', role: 'host', name: 'DJ' }, { peerId: 's1', role: 'speaker', name: 'Hill' }] },
    { code: 'BBBBBB', hostPeerId: 'h2', planner: 'helper', members: [{ peerId: 'h2', role: 'host', name: '' }] },
  ]);
  snapshot[0]?.members.pop();
  assert.equal(registry.list()[0]?.members.length, 2);
  registry.leave('h1');
  assert.deepEqual(registry.list().map((session) => session.code), ['BBBBBB']);
});

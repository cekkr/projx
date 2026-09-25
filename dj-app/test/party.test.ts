import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import WebSocket from 'ws';
import { createHelperServer } from 'appx-node-helper/app';
import { DEFAULT_CONFIG } from 'appx-node-helper/config';
import { parsePartyMode, PartyService } from '../src/main/party.ts';
import type { PartyStatus } from '../src/shared/ipc.ts';

const services: PartyService[] = [];
after(async () => {
  for (const service of services) await service.stop();
});

function newService(): PartyService {
  const service = new PartyService({ hostName: 'DJ', lanBindAddress: '127.0.0.1', connectTimeoutMs: 2_000 });
  services.push(service);
  return service;
}

function waitFor(service: PartyService, predicate: (status: PartyStatus) => boolean): Promise<PartyStatus> {
  return new Promise((resolve, reject) => {
    if (predicate(service.status)) return resolve(service.status);
    const timer = setTimeout(() => reject(new Error(`timeout; last status ${JSON.stringify(service.status)}`)), 2_000);
    const off = service.onStatus((status) => {
      if (predicate(status)) {
        clearTimeout(timer);
        off();
        resolve(status);
      }
    });
  });
}

async function joinAsSpeaker(url: string, sessionCode: string, name: string): Promise<WebSocket> {
  const socket = new WebSocket(url);
  await new Promise((resolve) => socket.once('open', resolve));
  socket.send(JSON.stringify({ v: 0, type: 'session.join', sessionCode, name }));
  return socket;
}

test('parsePartyMode validates untrusted IPC input', () => {
  assert.deepEqual(parsePartyMode({ kind: 'lan', port: 8787 }), { kind: 'lan', port: 8787 });
  assert.deepEqual(parsePartyMode({ kind: 'remote', url: ' wss://helper.example/ws ' }), { kind: 'remote', url: 'wss://helper.example/ws' });
  for (const bad of [null, 'lan', { kind: 'lan', port: -1 }, { kind: 'lan', port: 1.5 }, { kind: 'lan' }, { kind: 'remote', url: 'http://x' }, { kind: 'remote', url: 'nope' }, { kind: 'cloud' }]) {
    assert.throws(() => parsePartyMode(bad), Error, JSON.stringify(bad));
  }
});

test('LAN party embeds a helper, creates a session and tracks speakers', async () => {
  const service = newService();
  const live = await service.start({ kind: 'lan', port: 0 });
  assert.equal(live.state, 'live', live.error ?? '');
  assert.match(live.sessionCode ?? '', /^[A-HJ-NP-Z2-9]{6}$/);
  assert.equal(live.joinUrls.length, 1);
  assert.match(live.joinUrls[0] ?? '', /^ws:\/\/127\.0\.0\.1:\d+\/ws$/);

  const speaker = await joinAsSpeaker(live.joinUrls[0]!, live.sessionCode!, 'Kitchen');
  const withSpeaker = await waitFor(service, (s) => s.peers.some((p) => p.role === 'speaker'));
  assert.deepEqual(withSpeaker.peers.map((p) => [p.role, p.name]), [['host', 'DJ'], ['speaker', 'Kitchen']]);

  speaker.close();
  await waitFor(service, (s) => s.peers.length === 1);
  assert.equal((await service.stop()).state, 'idle');
});

test('remote party uses an existing helper; losing it is reported', async () => {
  const helper = createHelperServer({ ...DEFAULT_CONFIG, port: 0 });
  const { port } = await helper.listen();
  const service = newService();
  const live = await service.start({ kind: 'remote', url: `ws://127.0.0.1:${port}/ws` });
  assert.equal(live.state, 'live', live.error ?? '');

  await helper.close();
  const lost = await waitFor(service, (s) => s.state === 'error');
  assert.equal(lost.error, 'connection to the helper was lost');
  assert.equal((await service.stop()).state, 'idle');
});

test('unreachable helper ends in error, and a new start is allowed afterwards', async () => {
  const service = newService();
  const failed = await service.start({ kind: 'remote', url: 'ws://127.0.0.1:9/ws' });
  assert.equal(failed.state, 'error');
  assert.ok(failed.error);
  const retry = await service.start({ kind: 'lan', port: 0 });
  assert.equal(retry.state, 'live');
});

test('starting twice is refused', async () => {
  const service = newService();
  await service.start({ kind: 'lan', port: 0 });
  await assert.rejects(service.start({ kind: 'lan', port: 0 }), /cannot start a party while live/);
});

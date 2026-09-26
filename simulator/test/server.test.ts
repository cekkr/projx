// End to end: the simulator with its embedded helper, a fake DJ app host, simulated phones, the
// phone bridge endpoint, and the static routes.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PROTOCOL_VERSION } from 'appx-node-helper/protocol';
import { startSimulator, type Simulator } from '../src/server/app.ts';

let simulator: Simulator;

before(async () => {
  // Calibration is exercised in calibration.test.ts; keep it out of these timing-sensitive tests.
  simulator = await startSimulator({ port: 0, helperPort: 0, calibrationDebounceMs: 600_000 });
});

after(() => simulator.close());

async function bridge(device: string, method: string, params: Record<string, unknown> = {}) {
  const response = await fetch(`${simulator.url}api/bridge?device=${device}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 7, method, params }),
  });
  return response.json() as Promise<Record<string, any>>;
}

async function eventually<T>(read: () => T | Promise<T>, accept: (value: T) => boolean, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met: ${JSON.stringify(value).slice(0, 300)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test('phones see nearby parties through the bridge, like the planned native side', async () => {
  const reply = await bridge('p1', 'party.nearby');
  assert.equal(reply.id, 7);
  assert.equal(reply.ok, true);
  assert.equal(reply.result.location, 'ready');
  const booth = reply.result.sets.find((set: any) => set.name.includes('Hill booth'));
  assert.ok(booth?.reachable, JSON.stringify(reply.result.sets));
  assert.deepEqual((await bridge('p1', 'app.info')).result, { platform: 'android', appVersion: '0.1.0-simulator', bridgeVersion: 1 });
  assert.equal((await bridge('p1', 'party.join', { sessionCode: 'nope' })).error.code, 'invalid_params');
  assert.equal((await bridge('p1', 'party.join', { sessionCode: 'ZZZZZZ' })).error.code, 'session_not_found');
  assert.equal((await bridge('p1', 'acoustics.preview')).error.code, 'unknown_method');
  assert.equal((await bridge('nobody', 'party.nearby')).error.code, 'invalid_params');
});

test('the DJ app takes over the booth and simulated phones join it automatically', async () => {
  const socket = new WebSocket(simulator.helperUrl);
  const messages: Array<Record<string, any>> = [];
  socket.addEventListener('message', (event) => messages.push(JSON.parse(String(event.data))));
  await new Promise((resolve) => socket.addEventListener('open', resolve, { once: true }));
  socket.send(JSON.stringify({ v: PROTOCOL_VERSION, type: 'session.create', name: 'Test DJ' }));
  const created = (await eventually(() => messages.find((message) => message.type === 'session.created'), Boolean))!;

  const party = await eventually(
    () => simulator.simulation.parties().find((entry) => entry.sessionCode === created.sessionCode),
    (entry) => Boolean(entry?.booth && entry.phoneIds.length >= 3),
  );
  assert.equal(party?.source, 'dj-app');
  assert.equal(simulator.simulation.parties().filter((entry) => entry.booth).length, 1);
  // The DJ app sees the phones as speakers in its member list.
  const peers = messages.filter((message) => message.type === 'session.peers').at(-1)!;
  assert.ok(peers.peers.filter((peer: any) => peer.role === 'speaker').length >= 1);

  assert.equal((await bridge('p1', 'party.join', { sessionCode: created.sessionCode })).ok, true);
  const connected = (await bridge('p1', 'party.nearby')).result;
  const map = connected.joined.peerMap;
  assert.deepEqual(Object.keys(map).sort(), ['fartherCount', 'nearby', 'unlocatedCount']);
  for (const peer of map.nearby) assert.deepEqual(Object.keys(peer).sort(), ['name', 'peerId', 'sync']);
  assert.equal(map.nearby.length + map.fartherCount + map.unlocatedCount, connected.joined.speakerCount - 1);
  assert.ok(connected.sets.every((set: any) => !('peerMap' in set)));

  // A phone driven by its screen can leave, and is then not pulled back in automatically.
  assert.equal((await bridge('p1', 'party.leave')).ok, true);
  const snapshot = (await bridge('p1', 'party.nearby')).result;
  assert.equal(snapshot.joined, null);
  socket.close();
});

test('serves the real mobile UI with the simulated bridge, the dashboard, and nothing outside them', async () => {
  const phone = await (await fetch(`${simulator.url}phone/?device=p2`)).text();
  assert.match(phone, /<script src="\/web\/phone-bridge\.js"><\/script>\s*<script type="module" src="js\/main\.js">/);
  assert.equal((await fetch(`${simulator.url}phone/js/party.js`)).status, 200);
  assert.equal((await fetch(`${simulator.url}`)).status, 200);
  for (const path of ['web/..%2Fpackage.json', 'phone/..%2F..%2Fpackage.json', 'nope']) {
    const response = await fetch(`${simulator.url}${path}`);
    assert.equal(response.status, 404, path);
    await response.body?.cancel();
  }
  const bad = await fetch(`${simulator.url}api/settings`, { method: 'POST', body: JSON.stringify({ temperatureC: 900 }) });
  assert.equal(bad.status, 400);
  await bad.body?.cancel();
});

// End to end: the simulator with its embedded helper, a fake DJ app host, simulated phones, the
// phone bridge endpoint, and the static routes.

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { PROTOCOL_VERSION } from 'projx-node-helper/protocol';
import { startSimulator, type Simulator } from '../src/server/app.ts';
import { appleMusicPreviews, audioTypeOf, byteRange, isAppleUrl, type MusicSource } from '../src/server/music.ts';

let simulator: Simulator;
let folder: string;
/** The local track: 100 bytes 0, 1, 2, … 99. */
const TRACK = Uint8Array.from({ length: 100 }, (_, index) => index);

before(async () => {
  // Calibration is exercised in calibration.test.ts; keep it out of these timing-sensitive tests.
  // A fake music source: tests never reach the network.
  const music: MusicSource = {
    async random() {
      return { id: '42', title: 'Test track', artist: 'Tester', album: '', source: 'test', pageUrl: null };
    },
    audio: (id) => (id === '42' ? { contentType: 'audio/mp4', data: new Uint8Array([1, 2, 3]) } : null),
  };
  folder = await mkdtemp(join(tmpdir(), 'projx-simulator-'));
  const file = join(folder, 'set.mp3');
  await writeFile(file, TRACK);
  simulator = await startSimulator({
    port: 0, helperPort: 0, calibrationDebounceMs: 600_000, music,
    localTrack: { file, title: 'A long set', size: TRACK.length, contentType: 'audio/mpeg' },
  });
});

after(async () => {
  await simulator.close();
  await rm(folder, { recursive: true, force: true });
});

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
  await eventually(
    () => messages.findLast((message) => message.type === 'session.peers'),
    (message) => message?.peers.some((peer: any) => peer.role === 'speaker') === true,
  );

  // Like the DJ app, its PA reports the undelayable window; the helper plans the party, and the
  // simulator reads the helper's status in process, so phones there name their planner states.
  socket.send(JSON.stringify({ v: PROTOCOL_VERSION, type: 'acoustic.report', delayWindow: { minNanos: 0, maxNanos: 0 },
    bands: [true, true, true, true, true, true], maxBandSpreadNanos: 0, observations: [] }));
  // Membership can change at the same plan version while the socket receives its next snapshot.
  await eventually(
    () => ({ status: messages.findLast((message) => message.type === 'acoustic.status'), planner: simulator.simulation.alignment().planner }),
    ({ status, planner }) => status !== undefined && planner !== null
      && planner.planVersion === status.planVersion
      && planner.speakers.length === status.speakers.length
      && planner.speakers.every((speaker, index) => speaker.peerId === status.speakers[index].peerId),
  );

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

test('renders what a listener hears anywhere in the venue, and refuses points outside it', async () => {
  const response = await fetch(`${simulator.url}api/listen?x=0&y=0&mode=pa`);
  assert.equal(response.status, 200);
  const view = await response.json() as Record<string, any>;
  assert.equal(view.sampleRate, 48_000);
  assert.equal(view.speakers.length, 1, 'the PA alone');
  const [pa] = view.speakers;
  assert.equal(pa.kind, 'pa');
  assert.equal(pa.offsetMs, 0);
  const left = Buffer.from(pa.left, 'base64');
  assert.equal(left.byteLength % 4, 0);
  assert.ok(left.byteLength / 4 > 4_000, 'at least the band filters long');
  assert.ok(new Float32Array(left.buffer, left.byteOffset, left.byteLength / 4).some((value) => Math.abs(value) > 0.01));
  assert.equal((await fetch(`${simulator.url}api/listen?x=9999&y=0&mode=pa`)).status, 400);
  assert.equal((await fetch(`${simulator.url}api/listen?x=0&y=0&mode=loud`)).status, 400);
  assert.equal((await fetch(`${simulator.url}api/listen?mode=pa`)).status, 400);
});

test('hands out a track from the music source and serves its audio', async () => {
  const track = await (await fetch(`${simulator.url}api/music/random`, { method: 'POST', body: '{}' })).json() as Record<string, any>;
  assert.equal(track.title, 'Test track');
  const audio = await fetch(`${simulator.url}api/music/audio?id=${track.id}`);
  assert.equal(audio.headers.get('content-type'), 'audio/mp4');
  assert.deepEqual([...new Uint8Array(await audio.arrayBuffer())], [1, 2, 3]);
  assert.equal((await fetch(`${simulator.url}api/music/audio?id=7`)).status, 404);
});

test('Apple Music previews: a random catalogue song, fetched from Apple hosts only', async () => {
  const requested: string[] = [];
  const fake = (async (input: string | URL) => {
    const url = String(input);
    requested.push(url);
    if (url.startsWith('https://itunes.apple.com/search')) {
      return Response.json({ results: [
        { trackId: 1, trackName: 'Elsewhere', previewUrl: 'https://evil.example/preview.m4a' },
        { trackId: 2, trackName: 'Groove', artistName: 'Band', collectionName: 'LP', previewUrl: 'https://audio-ssl.itunes.apple.com/a.m4a', trackViewUrl: 'https://music.apple.com/x' },
      ] });
    }
    return new Response(new Uint8Array([9, 9]), { headers: { 'content-type': 'audio/x-m4p' } });
  }) as typeof fetch;
  const source = appleMusicPreviews({ fetch: fake, random: () => 0 });
  const track = await source.random();
  assert.deepEqual(track, { id: '2', title: 'Groove', artist: 'Band', album: 'LP', source: 'Apple Music preview', pageUrl: 'https://music.apple.com/x' });
  assert.deepEqual(source.audio('2'), { contentType: 'audio/mp4', data: new Uint8Array([9, 9]) });
  assert.ok(requested.every((url) => isAppleUrl(url)), requested.join(' '));
  assert.equal(isAppleUrl('https://apple.com.evil.example/x'), false);
  assert.equal(isAppleUrl('http://itunes.apple.com/x'), false);
});

test('streams the local track whole or by range, so the dashboard can seek in a long one', async () => {
  assert.deepEqual(await (await fetch(`${simulator.url}api/music/local`)).json(),
    { id: 'local', title: 'A long set', artist: '', album: '', source: 'Local file', pageUrl: null });
  const whole = await fetch(`${simulator.url}api/music/audio?id=local`);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get('accept-ranges'), 'bytes');
  assert.deepEqual(new Uint8Array(await whole.arrayBuffer()), TRACK);
  const part = await fetch(`${simulator.url}api/music/audio?id=local`, { headers: { range: 'bytes=10-19' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 10-19/100');
  assert.equal(part.headers.get('content-type'), 'audio/mpeg');
  assert.deepEqual([...new Uint8Array(await part.arrayBuffer())], [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  assert.equal((await fetch(`${simulator.url}api/music/audio?id=local`, { headers: { range: 'bytes=500-' } })).status, 416);
});

test('byte ranges and audio types', () => {
  assert.deepEqual(byteRange('bytes=0-', 100), { start: 0, end: 99 });
  assert.deepEqual(byteRange('bytes=90-200', 100), { start: 90, end: 99 });
  assert.deepEqual(byteRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.equal(byteRange('bytes=5-2', 100), null);
  assert.equal(byteRange('bytes=0-1,4-5', 100), null);
  assert.equal(byteRange('items=0-1', 100), null);
  assert.equal(audioTypeOf('/music/The Best of Beethoven - (320 Kbps).mp3'), 'audio/mpeg');
  assert.equal(audioTypeOf('track.FLAC'), 'audio/flac');
  assert.equal(audioTypeOf('notes.txt'), null);
});

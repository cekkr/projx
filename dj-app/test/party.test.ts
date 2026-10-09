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
  const service = new PartyService({
    hostName: 'DJ',
    lanBindAddress: '127.0.0.1',
    connectTimeoutMs: 2_000,
    // Solve each report at once instead of debouncing.
    plannerOptions: { debounceNanos: 0, minIntervalNanos: 0 },
  });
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
  assert.deepEqual(parsePartyMode({ kind: 'lan', port: 8787 }), { kind: 'lan', port: 8787, planner: 'helper', djSetLookaheadMs: 0 });
  assert.deepEqual(parsePartyMode({ kind: 'remote', url: ' wss://helper.example/ws ', planner: 'host', djSetLookaheadMs: 300 }), {
    kind: 'remote',
    url: 'wss://helper.example/ws',
    planner: 'host',
    djSetLookaheadMs: 300,
  });
  for (const bad of [
    null, 'lan', { kind: 'lan', port: -1 }, { kind: 'lan', port: 1.5 }, { kind: 'lan' }, { kind: 'remote', url: 'http://x' }, { kind: 'remote', url: 'nope' },
    { kind: 'cloud' }, { kind: 'lan', port: 1, planner: 'dj' },
    { kind: 'lan', port: 1, djSetLookaheadMs: -1 }, { kind: 'lan', port: 1, djSetLookaheadMs: 501 }, { kind: 'lan', port: 1, djSetLookaheadMs: 2.5 }, { kind: 'lan', port: 1, djSetLookaheadMs: '300' },
  ]) {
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

const MS = 1_000_000;

/** A raw speaker connection that keeps every JSON message it receives. */
async function speakerClient(url: string, sessionCode: string) {
  const socket = await joinAsSpeaker(url, sessionCode, 'Hill');
  const inbox: Array<Record<string, any>> = [];
  socket.on('message', (data) => inbox.push(JSON.parse(data.toString())));
  const next = async (type: string): Promise<Record<string, any>> => {
    const deadline = Date.now() + 2_000;
    for (;;) {
      const index = inbox.findIndex((message) => message.type === type);
      if (index >= 0) return inbox.splice(index, 1)[0]!;
      if (Date.now() > deadline) throw new Error(`no ${type}; inbox ${JSON.stringify(inbox)}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const { peerId } = await next('session.joined');
  const send = (message: Record<string, unknown>) => socket.send(JSON.stringify({ v: 0, ...message }));
  return { socket, next, send, peerId: peerId as string };
}

/** The speaker hears the PA 20 ms after its own 5 ms self path, so it must wait 15 ms. */
function reportHearing(hostId: string, speakerId: string) {
  const observe = (peerId: string, propagationNanos: number) => ({ peerId, band: 3, propagationNanos, sigmaNanos: 50_000, ageNanos: 0, relevance: 1 });
  return {
    type: 'acoustic.report',
    delayWindow: { minNanos: 0, maxNanos: 2_000 * MS },
    bands: [false, true, true, true, true, true],
    maxBandSpreadNanos: 0,
    observations: [observe(hostId, 20 * MS), observe(speakerId, 5 * MS)],
  };
}

const hostOf = (status: PartyStatus) => status.peers.find((peer) => peer.role === 'host')!.peerId;
const alignmentOf = (status: PartyStatus, peerId: string) => status.alignment?.speakers.find((speaker) => speaker.peerId === peerId);

test('by default the helper plans: the PA accepts 0 ms, the speaker is told to wait', async () => {
  const service = newService();
  const live = await service.start({ kind: 'lan', port: 0 });
  assert.equal(live.alignment?.planner, 'helper');

  const speaker = await speakerClient(live.joinUrls[0]!, live.sessionCode!);
  const hostId = hostOf(await waitFor(service, (s) => s.peers.length === 2));
  speaker.send(reportHearing(hostId, speaker.peerId));

  const plan = await speaker.next('acoustic.plan');
  assert.equal(plan.delayNanos, 15 * MS);
  assert.deepEqual(plan.bandGainDb, [null, 0, 0, 0, 0, 0]);
  speaker.send({ type: 'acoustic.ack', version: plan.version, accepted: true });

  const aligned = await waitFor(service, (s) => alignmentOf(s, speaker.peerId)?.ackedVersion === plan.version && alignmentOf(s, hostId)?.ackedVersion === plan.version);
  assert.equal(aligned.alignment?.coherent, true);
  assert.deepEqual(alignmentOf(aligned, speaker.peerId)?.bandGainDb, plan.bandGainDb);
  assert.equal(alignmentOf(aligned, speaker.peerId)?.equalized, false);
  assert.deepEqual(alignmentOf(aligned, hostId), { peerId: hostId, state: 'aligned', delayNanos: 0, planVersion: 1, ackedVersion: 1, reason: null, bandGainDb: [0, 0, 0, 0, 0, 0], equalized: false });
  speaker.socket.close();
  await service.stop();
});

test('host-planner sessions: this app solves the forwarded reports and sends the plans', async () => {
  const service = newService();
  const live = await service.start({ kind: 'lan', port: 0, planner: 'host' });
  assert.equal(live.alignment?.planner, 'host');

  const speaker = await speakerClient(live.joinUrls[0]!, live.sessionCode!);
  const hostId = hostOf(await waitFor(service, (s) => s.peers.length === 2));
  speaker.send(reportHearing(hostId, speaker.peerId));

  const plan = await speaker.next('acoustic.plan');
  assert.deepEqual(plan, { v: 0, type: 'acoustic.plan', version: 1, delayNanos: 15 * MS, bandGainDb: [null, 0, 0, 0, 0, 0], bandDelayNanos: [0, 0, 0, 0, 0, 0] });
  speaker.send({ type: 'acoustic.ack', version: 1, accepted: false, reason: 'out_of_window' });
  const rejected = await waitFor(service, (s) => alignmentOf(s, speaker.peerId)?.state === 'rejected');
  assert.equal(alignmentOf(rejected, speaker.peerId)?.reason, 'out_of_window');
  assert.deepEqual(alignmentOf(rejected, speaker.peerId)?.bandGainDb, plan.bandGainDb);
  assert.equal(alignmentOf(rejected, speaker.peerId)?.equalized, false);
  assert.equal(alignmentOf(rejected, hostId)?.ackedVersion, 1);

  speaker.socket.close();
  const left = await waitFor(service, (s) => s.alignment?.speakers.length === 1);
  assert.equal(left.alignment?.speakers[0]?.peerId, hostId);
  await service.stop();
});

test('a DJ set through this app waits for a speaker whose delivery needs it, within its look-ahead (§10.7)', async () => {
  for (const planner of ['helper', 'host'] as const) {
    const service = newService();
    const live = await service.start({ kind: 'lan', port: 0, planner, djSetLookaheadMs: 300 });
    assert.deepEqual(live.djSet, { lookaheadMs: 300, delayMs: null });
    const speaker = await speakerClient(live.joinUrls[0]!, live.sessionCode!);
    const hostId = hostOf(await waitFor(service, (s) => s.peers.length === 2));
    // It hears the DJ set 20 ms after its own 5 ms, but its program arrives no sooner than 160 ms.
    speaker.send({ ...reportHearing(hostId, speaker.peerId), delayWindow: { minNanos: 160 * MS, maxNanos: 2_000 * MS } });
    const plan = await speaker.next('acoustic.plan');
    assert.equal(plan.delayNanos, 160 * MS, planner);
    // The DJ set waits 145 ms: the speaker then plays as the DJ set's sound passes it.
    const waiting = await waitFor(service, (s) => s.djSet?.delayMs != null);
    assert.equal(waiting.djSet!.delayMs, 145, planner);
    assert.equal(alignmentOf(waiting, hostId)?.delayNanos, 145 * MS);
    speaker.socket.close();
    await service.stop();
  }
});

test('a helper with planning off leaves the planning to this app', async () => {
  const helper = createHelperServer({ ...DEFAULT_CONFIG, port: 0, planner: false });
  const { port } = await helper.listen();
  const service = newService();
  const live = await service.start({ kind: 'remote', url: `ws://127.0.0.1:${port}/ws` });
  assert.equal(live.alignment?.planner, 'host');
  await service.stop();
  await helper.close();
});

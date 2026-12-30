import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, test, type TestContext } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { createHelperServer } from 'projx-node-helper/app';
import { DEFAULT_CONFIG } from 'projx-node-helper/config';
import { encodeProgramDatagram } from '../src/shared/program-datagram.ts';
import { djNowNanos, parsePartyMode, PartyService } from '../src/main/party.ts';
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

function waitFor(service: PartyService, predicate: (status: PartyStatus) => boolean, timeoutMs = 2_000): Promise<PartyStatus> {
  return new Promise((resolve, reject) => {
    if (predicate(service.status)) return resolve(service.status);
    const timer = setTimeout(() => {
      off();
      reject(new Error(`timeout; last status ${JSON.stringify(service.status)}`));
    }, timeoutMs);
    const off = service.onStatus((status) => {
      if (predicate(status)) {
        clearTimeout(timer);
        off();
        resolve(status);
      }
    });
  });
}

async function serveFixture(t: TestContext) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, url: `ws://127.0.0.1:${address.port}/ws` };
}

async function joinAsSpeaker(url: string, sessionCode: string, name: string): Promise<WebSocket> {
  const socket = new WebSocket(url);
  await new Promise((resolve) => socket.once('open', resolve));
  socket.send(JSON.stringify({ v: 0, type: 'session.join', sessionCode, name }));
  return socket;
}

test('parsePartyMode validates untrusted IPC input', () => {
  assert.deepEqual(parsePartyMode({ kind: 'lan', port: 8787 }), { kind: 'lan', port: 8787, planner: 'helper', djSetLookaheadMs: 0, programLayout: 'stereo' });
  assert.deepEqual(parsePartyMode({ kind: 'remote', url: ' wss://helper.example/ws ', planner: 'host', djSetLookaheadMs: 300 }), {
    kind: 'remote',
    url: 'wss://helper.example/ws',
    planner: 'host',
    djSetLookaheadMs: 300,
    programLayout: 'stereo',
  });
  assert.equal(parsePartyMode({ kind: 'lan', port: 1, programLayout: 'surround' }).programLayout, 'surround');
  for (const bad of [
    null, 'lan', { kind: 'lan', port: -1 }, { kind: 'lan', port: 1.5 }, { kind: 'lan' }, { kind: 'remote', url: 'http://x' }, { kind: 'remote', url: 'nope' },
    { kind: 'cloud' }, { kind: 'lan', port: 1, planner: 'dj' },
    { kind: 'lan', port: 1, djSetLookaheadMs: -1 }, { kind: 'lan', port: 1, djSetLookaheadMs: 501 }, { kind: 'lan', port: 1, djSetLookaheadMs: 2.5 }, { kind: 'lan', port: 1, djSetLookaheadMs: '300' },
    { kind: 'lan', port: 1, programLayout: 'quad' }, { kind: 'lan', port: 1, programLayout: null },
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
  const measured = await waitFor(service, (s) => s.helperRoundTripNanos !== null);
  assert.ok(Number.isSafeInteger(measured.helperRoundTripNanos));
  assert.ok(measured.helperRoundTripNanos! >= 0);

  await helper.close();
  const lost = await waitFor(service, (s) => s.state === 'error');
  assert.equal(lost.error, 'connection to the helper was lost');
  assert.equal(lost.helperRoundTripNanos, null);
  assert.equal(lost.sessionCode, null);
  assert.deepEqual(lost.joinUrls, []);
  assert.equal((await service.stop()).state, 'idle');
});

test('a LAN speaker probes the exact DJ clock, even after a party restart', async () => {
  const service = newService();
  for (let party = 0; party < 2; party++) {
    const live = await service.start({ kind: 'lan', port: 0 });
    assert.equal(live.helperRoundTripNanos, null);
    const speaker = await speakerClient(live.joinUrls[0]!, live.sessionCode!);
    let t3: bigint | undefined;
    speaker.socket.on('message', (data) => {
      const received = djNowNanos();
      if (JSON.parse(data.toString()).type === 'clock.reply') t3 = received;
    });
    const t0 = djNowNanos();
    speaker.send({ type: 'clock.probe', t0: Number(t0) });
    const reply = await speaker.next('clock.reply');
    assert.equal(reply.t0, Number(t0));
    assert.ok(t3 !== undefined && t0 <= BigInt(reply.t1) && reply.t1 <= reply.t2 && BigInt(reply.t2) <= t3);
    await service.stop();
  }
});

test('a remote helper can stop answering clock probes without stopping the party', { timeout: 12_000 }, async (t) => {
  const { server, url } = await serveFixture(t);
  let firstProbeReceived = false;
  let answerProbe: (() => void) | undefined;
  server.on('connection', (socket) => {
    const send = (message: Record<string, unknown>) => socket.send(JSON.stringify({ v: 0, ...message }));
    send({ type: 'welcome', peerId: 'dj', protocolVersion: 0 });
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString());
      if (message.type === 'session.create') send({ type: 'session.created', sessionCode: 'ABCDEF', peerId: 'dj', planner: 'helper' });
      if (message.type !== 'clock.probe') return;
      if (!firstProbeReceived) {
        firstProbeReceived = true;
        send({ type: 'clock.reply', t0: message.t0 + 1, t1: 1, t2: 1 });
        send({ type: 'clock.reply', t0: message.t0, t1: null, t2: 1 });
        send({ type: 'clock.reply', t0: message.t0, t1: 2, t2: 1 });
        send({ v: 1, type: 'clock.reply', t0: message.t0, t1: 1, t2: 1 });
        return;
      }
      if (answerProbe) {
        send({ type: 'clock.reply', t0: message.t0, t1: 1, t2: 1 });
        answerProbe();
        answerProbe = undefined;
      }
    });
  });
  const service = newService();
  assert.equal((await service.start({ kind: 'remote', url })).state, 'live');
  // Hold the first valid reply until the following probe and record any earlier measurements.
  const updates: number[] = [];
  const off = service.onStatus((status) => {
    if (status.helperRoundTripNanos !== null) updates.push(status.helperRoundTripNanos);
  });
  t.after(off);
  await new Promise<void>((resolve) => { answerProbe = resolve; });
  assert.deepEqual(updates, []);
  await waitFor(service, (s) => s.helperRoundTripNanos !== null);
  await waitFor(service, (s) => s.helperRoundTripNanos === null, 9_000);
  assert.equal(service.status.state, 'live');
  await service.stop();
});

test('an incompatible welcome fails before creating a session', async (t) => {
  const { server, url } = await serveFixture(t);
  const received: string[] = [];
  server.on('connection', (socket) => {
    socket.on('message', (data) => received.push(data.toString()));
    socket.send(JSON.stringify({ v: 1, type: 'welcome', protocolVersion: 1, peerId: 'dj' }));
  });
  const result = await newService().start({ kind: 'remote', url });
  assert.equal(result.state, 'error');
  assert.match(result.error ?? '', /incompatible protocol version/);
  assert.deepEqual(received, []);
});

test('stopping during startup closes a pending connection and allows an immediate restart', async (t) => {
  const { server, url } = await serveFixture(t);
  const service = newService();
  const connection = once(server, 'connection');
  const start = service.start({ kind: 'remote', url });
  const [socket] = await connection as [WebSocket]; // This helper never sends welcome.
  const disconnected = once(socket, 'close');
  const [stopA, stopB] = await Promise.all([service.stop(), service.stop()]);
  assert.equal(stopA.state, 'idle');
  assert.equal(stopB.state, 'idle');
  assert.notEqual((await start).state, 'live');
  await disconnected;
  assert.equal((await service.start({ kind: 'lan', port: 0 })).state, 'live');
});

test('unreachable helper ends in error, and a new start is allowed afterwards', async () => {
  const service = newService();
  const failed = await service.start({ kind: 'remote', url: 'ws://127.0.0.1:9/ws' });
  assert.equal(failed.state, 'error');
  assert.ok(failed.error);
  const retry = await service.start({ kind: 'lan', port: 0 });
  assert.equal(retry.state, 'live');
});

test('a failed LAN bind leaves the service ready for another port', async (t) => {
  const occupied = createHelperServer({ ...DEFAULT_CONFIG, port: 0 });
  t.after(() => occupied.close());
  const { port } = await occupied.listen();
  const service = newService();
  const failed = await service.start({ kind: 'lan', port });
  assert.equal(failed.state, 'error');
  assert.match(failed.error ?? '', /EADDRINUSE/);
  assert.equal((await service.start({ kind: 'lan', port: 0 })).state, 'live');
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
  const frames: Buffer[] = [];
  socket.on('message', (data: Buffer, isBinary) => {
    if (isBinary) frames.push(data);
    else inbox.push(JSON.parse(data.toString()));
  });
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
  return { socket, next, send, frames, peerId: peerId as string };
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

const monoHead = '4f707573486561640101380180bb0000000000';
const opusHead = '4f707573486561640102380180bb0000000000';

test('the DJ announces increasing epochs and rejects stale callers across party restarts', async () => {
  const service = newService();
  const mode = { kind: 'lan', port: 0 } as const;
  const live = await service.start(mode);
  const speaker = await speakerClient(live.joinUrls[0]!, live.sessionCode!);
  const hostId = hostOf(await waitFor(service, (status) => status.peers.length === 2));
  assert.throws(() => service.announceProgramStream(speaker.peerId, '99', opusHead), /does not belong/);
  assert.throws(() => service.announceProgramStream(hostId, 99, opusHead), /Invalid program stream/);
  assert.throws(() => service.announceProgramStream(hostId, '99', monoHead), /channel layout/);
  assert.equal(service.announceProgramStream(hostId, '9007199254740993', opusHead), 1);
  assert.deepEqual(await speaker.next('program.stream'), { v: 0, type: 'program.stream', epoch: 1, firstSequence: '9007199254740993', opusHead });
  assert.equal(service.announceProgramStream(hostId, '100', opusHead), 2);
  assert.deepEqual(await speaker.next('program.stream'), { v: 0, type: 'program.stream', epoch: 2, firstSequence: '100', opusHead });
  await service.stop();

  await service.start(mode);
  const newHostId = hostOf(await waitFor(service, (status) => status.peers.length === 1));
  assert.throws(() => service.announceProgramStream(hostId, '100', opusHead), /does not belong/);
  assert.equal(service.announceProgramStream(newHostId, '0', opusHead), 1);
  await service.stop();
});

test('the live program reaches speakers only in the announced epoch and from its own party', async () => {
  const service = newService();
  const live = await service.start({ kind: 'lan', port: 0 });
  const speaker = await speakerClient(live.joinUrls[0]!, live.sessionCode!);
  const hostId = hostOf(await waitFor(service, (status) => status.peers.length === 2));
  const frame = (epoch: number, sequence: bigint) => encodeProgramDatagram({
    epoch, sequence, captureReferenceNanos: 5n, presentationReferenceNanos: 9n, payload: Uint8Array.of(0xf0, 1, 2),
  })!;
  assert.equal(service.sendProgramFrame(hostId, frame(1, 0n)), false, 'nothing is announced yet');
  assert.throws(() => service.announceProgramStream(hostId, '0', opusHead, -1), /Invalid program stream/);
  assert.equal(service.announceProgramStream(hostId, '0', opusHead, 23_000_000), 1);
  assert.equal((await speaker.next('program.stream')).paLatencyNanos, 23_000_000);
  assert.equal(service.sendProgramFrame(hostId, frame(1, 0n)), true);
  assert.equal(service.sendProgramFrame(hostId, frame(2, 1n)), false, 'another epoch');
  assert.equal(service.sendProgramFrame(speaker.peerId, frame(1, 1n)), false, 'another peer');
  assert.equal(service.sendProgramFrame(hostId, 'frame'), false);
  assert.equal(service.sendProgramFrame(hostId, Uint8Array.of(1, 2, 3)), false);
  assert.equal(service.sendProgramFrame(hostId, frame(1, 2n)), true);
  const deadline = Date.now() + 2_000;
  while (speaker.frames.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(speaker.frames.map((bytes) => new Uint8Array(bytes)), [frame(1, 0n), frame(1, 2n)]);
  await service.stop();
  assert.equal(service.sendProgramFrame(hostId, frame(1, 3n)), false);
});

test('the DJ keeps older helpers free of program announcements', async (t) => {
  const { server, url } = await serveFixture(t);
  const received: string[] = [];
  server.on('connection', (socket) => {
    const send = (message: Record<string, unknown>) => socket.send(JSON.stringify({ v: 0, ...message }));
    send({ type: 'welcome', peerId: 'legacy-host', protocolVersion: 0 });
    socket.on('message', (data) => {
      const { type } = JSON.parse(data.toString());
      received.push(type);
      if (type === 'session.create') send({ type: 'session.created', sessionCode: 'ABCDEF', peerId: 'legacy-host', planner: 'helper' });
    });
  });
  const service = newService();
  assert.equal((await service.start({ kind: 'remote', url })).state, 'live');
  assert.equal(service.announceProgramStream('legacy-host', '42', monoHead), null);
  assert.equal(service.status.programLayout, 'mono', 'without channel plans the party hears a mono program');
  assert.throws(() => service.announceProgramStream('legacy-host', '42', opusHead), /channel layout/);
  await service.stop();
  assert.ok(!received.includes('program.stream'));
});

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
  assert.deepEqual(await speaker.next('acoustic.state'), { v: 0, type: 'acoustic.state', state: 'waiting', planVersion: 0 });
  const hostId = hostOf(await waitFor(service, (s) => s.peers.length === 2));
  speaker.send(reportHearing(hostId, speaker.peerId));

  const plan = await speaker.next('acoustic.plan');
  assert.deepEqual(plan, { v: 0, type: 'acoustic.plan', version: 1, delayNanos: 15 * MS, bandGainDb: [null, 0, 0, 0, 0, 0], bandDelayNanos: [0, 0, 0, 0, 0, 0] });
  assert.deepEqual(await speaker.next('acoustic.state'), { v: 0, type: 'acoustic.state', state: 'aligned', planVersion: 1 });
  speaker.send({ type: 'acoustic.ack', version: 1, accepted: false, reason: 'out_of_window' });
  const rejected = await waitFor(service, (s) => alignmentOf(s, speaker.peerId)?.state === 'rejected');
  assert.equal(alignmentOf(rejected, speaker.peerId)?.reason, 'out_of_window');
  assert.deepEqual(alignmentOf(rejected, speaker.peerId)?.bandGainDb, plan.bandGainDb);
  assert.equal(alignmentOf(rejected, speaker.peerId)?.equalized, false);
  assert.equal(alignmentOf(rejected, hostId)?.ackedVersion, 1);
  assert.deepEqual(await speaker.next('acoustic.state'), { v: 0, type: 'acoustic.state', state: 'rejected', planVersion: 1 });

  speaker.socket.close();
  const left = await waitFor(service, (s) => s.alignment?.speakers.length === 1);
  assert.equal(left.alignment?.speakers[0]?.peerId, hostId);
  await service.stop();
});

test('host planning keeps sending plans on a helper that does not advertise speaker state', async (t) => {
  const { server, url } = await serveFixture(t);
  const received: string[] = [];
  server.on('connection', (socket) => {
    const send = (message: Record<string, unknown>) => socket.send(JSON.stringify({ v: 0, ...message }));
    send({ type: 'welcome', peerId: 'dj', protocolVersion: 0 });
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString());
      received.push(message.type);
      if (message.type === 'session.create') {
        send({ type: 'session.created', sessionCode: 'ABCDEF', peerId: 'dj', planner: 'host' });
        send({ type: 'session.peers', sessionCode: 'ABCDEF', peers: [
          { peerId: 'dj', role: 'host', name: 'DJ' }, { peerId: 'phone', role: 'speaker', name: 'Phone' },
        ] });
        send({ ...reportHearing('dj', 'phone'), from: 'phone' });
      }
      if (message.type === 'acoustic.plan') {
        send({ type: 'acoustic.ack', from: 'phone', accepted: true, version: message.version });
      }
    });
  });
  const service = newService();
  const live = await service.start({ kind: 'remote', url, planner: 'host' });
  assert.equal(live.state, 'live');
  await waitFor(service, (status) => (alignmentOf(status, 'phone')?.ackedVersion ?? 0) > 0);
  await service.stop();
  assert.ok(received.includes('acoustic.plan'));
  assert.ok(!received.includes('acoustic.state'));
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

test('the party announces its channels and leans speakers to their side of the stage (§11)', async () => {
  for (const planner of ['helper', 'host'] as const) {
    for (const [programLayout, channels] of [['stereo', 2], ['surround', 6], ['mono', 0]] as const) {
      const label = `${planner} ${programLayout}`;
      const service = newService();
      const live = await service.start({ kind: 'lan', port: 0, planner, programLayout });
      assert.equal(live.programLayout, programLayout);
      const speakers = await Promise.all([0, 1].map(() => speakerClient(live.joinUrls[0]!, live.sessionCode!)));
      const hostId = hostOf(await waitFor(service, (s) => s.peers.length === 3));
      // One either side of the stage's axis: each hears its own side's loudspeaker first.
      speakers.forEach((speaker, index) => {
        const [leftNanos, rightNanos] = index === 0 ? [20 * MS, 28 * MS] : [28 * MS, 20 * MS];
        speaker.send({ ...reportHearing(hostId, speaker.peerId), hostSides: { leftNanos, rightNanos, sigmaNanos: 50_000 } });
      });
      const status = await waitFor(service, (s) => speakers.every(({ peerId }) => alignmentOf(s, peerId)?.state === 'aligned'
        && (channels === 0 || alignmentOf(s, peerId)?.channelGain !== undefined)));
      const gains = speakers.map(({ peerId }) => alignmentOf(status, peerId)!.channelGain);
      if (channels === 0) assert.deepEqual(gains, [undefined, undefined], label);
      else {
        assert.ok(gains.every((mix) => mix!.length === channels), label);
        if (programLayout === 'stereo') assert.ok(gains[0]![0]! > gains[0]![1]! && gains[1]![1]! > gains[1]![0]!, `${label}: ${JSON.stringify(gains)}`);
        // The PA plays the front beside them; two phones alone carry the surrounds.
        else assert.ok(gains.every((mix) => mix![4]! + mix![5]! > 0.3), `${label}: ${JSON.stringify(gains)}`);
      }
      const head = programLayout === 'mono' ? monoHead : opusHead;
      assert.equal(service.announceProgramStream(hostId, '7', head), 1);
      assert.deepEqual(await speakers[0]!.next('program.stream'), {
        v: 0, type: 'program.stream', epoch: 1, firstSequence: '7', opusHead: head, ...(programLayout === 'surround' ? { layout: 'surround' } : {}),
      });
      for (const { socket } of speakers) socket.close();
      await service.stop();
    }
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

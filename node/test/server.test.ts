// End-to-end tests: a real helper on an ephemeral port, driven by Node's built-in WebSocket client.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { createHelperServer, WEBSOCKET_PATH, type HelperServer } from '../src/app.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { PROTOCOL_VERSION } from '../src/protocol.ts';

type Message = Record<string, any>;

interface TestPeer {
  send(message: Message): void;
  sendRaw(data: string | Uint8Array): void;
  /** Next message, or next of `type` if given. */
  next(type?: string): Promise<Message | ArrayBuffer>;
  close(): void;
}

let server: HelperServer;
let baseUrl: string;
let wsUrl: string;
let clock = 1_000;

before(async () => {
  server = createHelperServer({ ...DEFAULT_CONFIG, port: 0 }, () => (clock += 10));
  const address = await server.listen();
  baseUrl = `http://127.0.0.1:${address.port}`;
  wsUrl = `ws://127.0.0.1:${address.port}${WEBSOCKET_PATH}`;
});

after(() => server.close());

async function connect(url = wsUrl): Promise<TestPeer & { peerId: string }> {
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  const inbox: Array<Message | ArrayBuffer> = [];
  let notify: (() => void) | undefined;

  socket.addEventListener('message', (event) => {
    inbox.push(typeof event.data === 'string' ? JSON.parse(event.data) : event.data);
    notify?.();
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });

  const peer: TestPeer = {
    send: (message) => socket.send(JSON.stringify({ v: PROTOCOL_VERSION, ...message })),
    sendRaw: (data) => socket.send(data),
    async next(type) {
      const deadline = Date.now() + 2_000;
      for (;;) {
        const index = type === undefined ? (inbox.length ? 0 : -1)
          : inbox.findIndex((m) => type === 'binary' ? m instanceof ArrayBuffer : (m as Message).type === type);
        if (index >= 0) {
          return inbox.splice(index, 1)[0]!;
        }
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for ${type}; inbox: ${JSON.stringify(inbox)}`);
        }
        await new Promise<void>((resolve) => {
          notify = resolve;
          setTimeout(resolve, 50);
        });
      }
    },
    close: () => socket.close(),
  };
  const welcome = (await peer.next('welcome')) as Message;
  assert.equal(welcome.protocolVersion, PROTOCOL_VERSION);
  return { ...peer, peerId: welcome.peerId };
}

async function session(url = wsUrl, planner?: 'helper' | 'host') {
  const host = await connect(url);
  host.send({ type: 'session.create', name: 'DJ', ...(planner ? { planner } : {}) });
  const created = (await host.next('session.created')) as Message;
  const speaker = await connect(url);
  speaker.send({ type: 'session.join', sessionCode: created.sessionCode.toLowerCase(), name: 'Kitchen' });
  const joined = (await speaker.next('session.joined')) as Message;
  return { host, speaker, code: created.sessionCode as string, joined, created };
}

describe('HTTP', () => {
  test('GET /health reports status and protocol version', async () => {
    const response = await fetch(`${baseUrl}/health`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as Message;
    assert.equal(body.status, 'ok');
    assert.equal(body.name, 'projx-node-helper');
    assert.equal(body.protocolVersion, PROTOCOL_VERSION);
  });

  test('unknown paths are 404', async () => {
    const response = await fetch(`${baseUrl}/nope`);
    assert.equal(response.status, 404);
    await response.body?.cancel();
  });

  test('an occupied port rejects startup and the failed helper can close', async () => {
    const conflicting = createHelperServer({ ...DEFAULT_CONFIG, port: Number(new URL(baseUrl).port) });
    try {
      await assert.rejects(conflicting.listen(), { code: 'EADDRINUSE' });
    } finally {
      await conflicting.close();
    }
  });
});

describe('sessions over WebSocket', () => {
  test('host creates, speaker joins, both receive the member list', async () => {
    const { host, speaker, code, joined } = await session();
    assert.equal(joined.hostPeerId, host.peerId);
    assert.equal(joined.sessionCode, code);

    for (const peer of [host, speaker]) {
      let peers = (await peer.next('session.peers')) as Message;
      if (peers.peers.length === 1) {
        peers = (await peer.next('session.peers')) as Message;
      }
      assert.deepEqual(peers.peers, [
        { peerId: host.peerId, role: 'host', name: 'DJ' },
        { peerId: speaker.peerId, role: 'speaker', name: 'Kitchen' },
      ]);
    }
    const snapshot = server.sessions().find((entry) => entry.code === code);
    assert.deepEqual(snapshot?.members.map((member) => member.role), ['host', 'speaker']);
    host.close();
    speaker.close();
  });

  test('joining an unknown session fails', async () => {
    const peer = await connect();
    peer.send({ type: 'session.join', sessionCode: 'ZZZZZZ' });
    const error = (await peer.next('error')) as Message;
    assert.equal(error.code, 'session_not_found');
    peer.close();
  });

  test('host leaving closes the session for speakers', async () => {
    const { host, speaker, code } = await session();
    host.close();
    const closed = (await speaker.next('session.closed')) as Message;
    assert.deepEqual(closed, { v: PROTOCOL_VERSION, type: 'session.closed', sessionCode: code, reason: 'host_left' });
    speaker.close();
  });

  test('malformed and wrong-version frames are rejected', async () => {
    const peer = await connect();
    peer.sendRaw('{');
    assert.equal(((await peer.next('error')) as Message).code, 'bad_message');
    peer.sendRaw(JSON.stringify({ v: 99, type: 'session.leave' }));
    assert.equal(((await peer.next('error')) as Message).code, 'unsupported_version');
    peer.close();
  });
});

describe('clock probes', () => {
  test('reply echoes t0 and stamps receive and send times on the helper clock', async () => {
    const peer = await connect();
    peer.send({ type: 'clock.probe', t0: 123 });
    const reply = (await peer.next('clock.reply')) as Message;
    assert.equal(reply.t0, 123);
    assert.ok(Number.isSafeInteger(reply.t1));
    assert.ok(reply.t2 > reply.t1);
    peer.close();
  });
});

test('only the host announces streams, with late-join replay scoped to the party', async () => {
  const { host, speaker, code, created } = await session();
  const other = await session(wsUrl, 'host');
  const late = await connect();
  const stream = { type: 'program.stream', epoch: 7, firstSequence: '9007199254740993', opusHead: '4f707573486561640101380180bb0000000000' };
  try {
    assert.equal(created.programStream, true);
    assert.equal(other.created.programStream, true);
    speaker.send(stream);
    assert.equal(((await speaker.next('error')) as Message).code, 'forbidden');
    host.send({ ...stream, extra: 'discarded' });
    assert.deepEqual(await speaker.next('program.stream'), { v: 0, ...stream });
    for (const epoch of [7, 6]) {
      host.send({ ...stream, epoch, firstSequence: '1' });
      assert.equal(((await host.next('error')) as Message).code, 'bad_message');
    }
    late.send({ type: 'session.join', sessionCode: code });
    assert.equal(((await late.next()) as Message).type, 'session.joined');
    assert.deepEqual(await late.next(), { v: 0, ...stream });

    const reset = { ...stream, epoch: 8, firstSequence: '22' };
    host.send(reset);
    for (const peer of [speaker, late]) assert.deepEqual(await peer.next('program.stream'), { v: 0, ...reset });
    late.send({ type: 'session.leave' });
    await late.next('session.left');
    late.send({ type: 'session.join', sessionCode: code });
    await late.next('session.joined');
    assert.deepEqual(await late.next('program.stream'), { v: 0, ...reset });
    const otherStream = { ...stream, epoch: 1 };
    other.host.send(otherStream);
    assert.deepEqual(await other.speaker.next('program.stream'), { v: 0, ...otherStream });
  } finally {
    for (const peer of [host, speaker, late, other.host, other.speaker]) peer.close();
  }
});

describe('relay', () => {
  test('speaker to host, host to one speaker, host to all', async () => {
    const { host, speaker } = await session();

    speaker.send({ type: 'relay', to: 'host', payload: { hello: 'dj' } });
    assert.deepEqual(await host.next('relay'), { v: PROTOCOL_VERSION, type: 'relay', from: speaker.peerId, payload: { hello: 'dj' } });

    host.send({ type: 'relay', to: speaker.peerId, payload: { n: 1 } });
    assert.deepEqual(((await speaker.next('relay')) as Message).payload, { n: 1 });

    host.send({ type: 'relay', to: 'all', payload: { n: 2 } });
    assert.deepEqual(((await speaker.next('relay')) as Message).payload, { n: 2 });

    host.close();
    speaker.close();
  });

  test('speakers cannot address other speakers', async () => {
    const { host, speaker, code } = await session();
    const other = await connect();
    other.send({ type: 'session.join', sessionCode: code });
    await other.next('session.joined');

    speaker.send({ type: 'relay', to: other.peerId, payload: {} });
    assert.equal(((await speaker.next('error')) as Message).code, 'forbidden');
    for (const peer of [host, speaker, other]) peer.close();
  });

  test('relay outside a session fails', async () => {
    const peer = await connect();
    peer.send({ type: 'relay', to: 'host', payload: {} });
    assert.equal(((await peer.next('error')) as Message).code, 'not_in_session');
    peer.close();
  });
});

describe('audio fan-out', () => {
  test('host binary frames reach speakers unchanged; speakers may not send audio', async () => {
    const { host, speaker } = await session();

    host.sendRaw(new Uint8Array([1, 2, 3, 4]));
    const frame = (await speaker.next('binary')) as ArrayBuffer;
    assert.deepEqual([...new Uint8Array(frame)], [1, 2, 3, 4]);

    speaker.sendRaw(new Uint8Array([9]));
    assert.equal(((await speaker.next('error')) as Message).code, 'forbidden');

    host.close();
    speaker.close();
  });
});

describe('spatial alignment planning', () => {
  const MS = 1_000_000;
  const report = (observations: Message[], maxNanos = 2_000 * MS) => ({
    type: 'acoustic.report',
    delayWindow: { minNanos: 0, maxNanos },
    bands: [true, true, true, true, true, true],
    maxBandSpreadNanos: 0,
    observations,
  });
  const observe = (peerId: string, propagationNanos: number) => ({
    peerId,
    band: 3,
    propagationNanos,
    sigmaNanos: 50_000,
    ageNanos: 0,
    relevance: 1,
  });
  let planning: HelperServer;
  let planningUrl: string;

  before(async () => {
    // No debounce or spacing, so each report is solved at once.
    planning = createHelperServer(
      { ...DEFAULT_CONFIG, port: 0, plannerOptions: { debounceNanos: 0, minIntervalNanos: 0 } },
      () => (clock += 10),
    );
    planningUrl = `ws://127.0.0.1:${(await planning.listen()).port}${WEBSOCKET_PATH}`;
  });
  after(() => planning.close());

  test('the helper plans by default: reports in, plans and status out, acks recorded', async () => {
    const { host, speaker, created } = await session(planningUrl);
    assert.equal(created.planner, 'helper');
    assert.equal(created.speakerState, true);
    assert.deepEqual(await speaker.next('acoustic.state'), { v: 0, type: 'acoustic.state', state: 'waiting', planVersion: 0 });

    // The undelayable PA, and a phone that hears the PA 20 ms after its own 5 ms self path.
    host.send(report([], 0));
    speaker.send(report([observe(host.peerId, 20 * MS), observe(speaker.peerId, 5 * MS)]));
    const hostPlan = (await host.next('acoustic.plan')) as Message;
    const speakerPlan = (await speaker.next('acoustic.plan')) as Message;
    assert.deepEqual(speakerPlan, {
      v: PROTOCOL_VERSION,
      type: 'acoustic.plan',
      version: 1,
      delayNanos: 15 * MS,
      bandGainDb: [0, 0, 0, 0, 0, 0],
      bandDelayNanos: [0, 0, 0, 0, 0, 0],
    });
    assert.equal(hostPlan.delayNanos, 0);
    assert.deepEqual(await speaker.next('acoustic.state'), { v: 0, type: 'acoustic.state', state: 'aligned', planVersion: 1 });

    let status = (await host.next('acoustic.status')) as Message;
    while (status.planVersion !== 1) status = (await host.next('acoustic.status')) as Message;
    assert.equal(status.coherent, true);
    assert.deepEqual(status.speakers[1].bandGainDb, speakerPlan.bandGainDb);
    assert.equal(status.speakers[1].equalized, false);
    assert.deepEqual(status.speakers.map((entry: Message) => [entry.state, entry.delayNanos]), [['aligned', 0], ['aligned', 15 * MS]]);

    speaker.send({ type: 'acoustic.ack', version: 1, accepted: true });
    for (;;) {
      status = (await host.next('acoustic.status')) as Message;
      if (status.speakers[1].ackedVersion === 1) break;
    }
    // An embedding program (the simulator) reads the same status in process; a host-planner or unknown
    // session has none.
    const { v: _sv, type: _st, ...sent } = status;
    assert.deepEqual(planning.plannerStatus(created.sessionCode), sent);
    assert.equal(planning.plannerStatus('NOSUCH'), null);

    speaker.send({ ...report([observe(host.peerId, 20 * MS)]), delayWindow: { minNanos: 2_000 * MS, maxNanos: 2_000 * MS } });
    assert.deepEqual(await speaker.next('acoustic.state'), { v: 0, type: 'acoustic.state', state: 'late', planVersion: 1 });
    speaker.send(report([observe(host.peerId, 20 * MS), observe(speaker.peerId, 5 * MS)]));
    assert.deepEqual(await speaker.next('acoustic.state'), { v: 0, type: 'acoustic.state', state: 'aligned', planVersion: 1 });

    const { v: _v, type: _type, ...entry } = speakerPlan;
    for (const peer of [speaker, host]) {
      peer.send({ type: 'acoustic.plan', to: speaker.peerId, ...entry });
      assert.equal(((await peer.next('error')) as Message).code, 'forbidden');
      peer.send({ type: 'acoustic.state', to: speaker.peerId, state: 'late', planVersion: 1 });
      assert.equal(((await peer.next('error')) as Message).code, 'forbidden');
    }
    host.close();
    speaker.close();
  });

  test('only an authorized host can send a validated state privately to a speaker in its session', async () => {
    const { host, speaker, code } = await session(planningUrl, 'host');
    const other = await connect(planningUrl);
    const outside = await connect(planningUrl);
    other.send({ type: 'session.join', sessionCode: code });
    await other.next('session.joined');
    const state = { type: 'acoustic.state', to: speaker.peerId, state: 'wavefront', planVersion: 7, bandLimited: true };
    for (const malformed of [{ planVersion: -1 }, { planVersion: true }, { state: 'late' }, { bandLimited: 1 }]) {
      host.send({ ...state, ...malformed });
      assert.equal(((await host.next('error')) as Message).code, 'bad_message');
    }
    speaker.send(state);
    assert.equal(((await speaker.next('error')) as Message).code, 'forbidden');
    host.send({ ...state, to: outside.peerId });
    assert.equal(((await host.next('error')) as Message).code, 'unknown_peer');
    host.send({ ...state, unrelated: { peerId: other.peerId } });
    assert.deepEqual(await speaker.next('acoustic.state'), { v: 0, type: 'acoustic.state', state: 'wavefront', planVersion: 7, bandLimited: true });
    host.send({ type: 'acoustic.state', to: other.peerId, state: 'waiting', planVersion: 0 });
    assert.deepEqual(await other.next('acoustic.state'), { v: 0, type: 'acoustic.state', state: 'waiting', planVersion: 0 });
    for (const peer of [host, speaker, other, outside]) peer.close();
  });

  test('host-planner sessions: reports and acks are forwarded to the host, plans to one speaker', async () => {
    const { host, speaker, created } = await session(planningUrl, 'host');
    assert.equal(created.planner, 'host');

    const sent = report([observe(speaker.peerId, 5 * MS)]);
    speaker.send(sent);
    const { type: _type, ...fields } = sent;
    assert.deepEqual(await host.next('acoustic.report'), { v: PROTOCOL_VERSION, type: 'acoustic.report', ...fields, from: speaker.peerId });

    const plan = { version: 1, delayNanos: 3 * MS, bandGainDb: [0, 0, 0, 0, 0, 0], bandDelayNanos: [0, 0, 0, 0, 0, 0] };
    host.send({ type: 'acoustic.plan', to: speaker.peerId, ...plan });
    assert.deepEqual(await speaker.next('acoustic.plan'), { v: PROTOCOL_VERSION, type: 'acoustic.plan', ...plan });

    speaker.send({ type: 'acoustic.ack', version: 1, accepted: false, reason: 'out_of_window' });
    assert.deepEqual(await host.next('acoustic.ack'), {
      v: PROTOCOL_VERSION,
      type: 'acoustic.ack',
      version: 1,
      accepted: false,
      reason: 'out_of_window',
      from: speaker.peerId,
    });

    host.send(report([]));
    assert.equal(((await host.next('error')) as Message).code, 'forbidden');
    host.send({ type: 'acoustic.plan', to: 'nobody', ...plan });
    assert.equal(((await host.next('error')) as Message).code, 'unknown_peer');
    host.close();
    speaker.close();
  });

  test('a helper with planning off makes the host the planner; reports need a session', async () => {
    const off = createHelperServer({ ...DEFAULT_CONFIG, port: 0, planner: false }, () => (clock += 10));
    const url = `ws://127.0.0.1:${(await off.listen()).port}${WEBSOCKET_PATH}`;
    const { host, speaker, created } = await session(url);
    assert.equal(created.planner, 'host');
    host.close();
    speaker.close();
    await off.close();

    const loner = await connect(planningUrl);
    loner.send(report([]));
    assert.equal(((await loner.next('error')) as Message).code, 'not_in_session');
    loner.close();
  });
});

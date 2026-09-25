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
  /** Next message of `type`, skipping others (for example `session.peers` broadcasts). */
  next(type: string): Promise<Message | ArrayBuffer>;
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

async function connect(): Promise<TestPeer & { peerId: string }> {
  const socket = new WebSocket(wsUrl);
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
        const index = inbox.findIndex((m) => (type === 'binary' ? m instanceof ArrayBuffer : (m as Message).type === type));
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

async function session() {
  const host = await connect();
  host.send({ type: 'session.create', name: 'DJ' });
  const created = (await host.next('session.created')) as Message;
  const speaker = await connect();
  speaker.send({ type: 'session.join', sessionCode: created.sessionCode.toLowerCase(), name: 'Kitchen' });
  const joined = (await speaker.next('session.joined')) as Message;
  return { host, speaker, code: created.sessionCode as string, joined };
}

describe('HTTP', () => {
  test('GET /health reports status and protocol version', async () => {
    const response = await fetch(`${baseUrl}/health`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as Message;
    assert.equal(body.status, 'ok');
    assert.equal(body.name, 'appx-node-helper');
    assert.equal(body.protocolVersion, PROTOCOL_VERSION);
  });

  test('unknown paths are 404', async () => {
    const response = await fetch(`${baseUrl}/nope`);
    assert.equal(response.status, 404);
    await response.body?.cancel();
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

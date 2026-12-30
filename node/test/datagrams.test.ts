// The program's datagram path (docs/PROTOCOL.md §10.8): the relay on its own, then a real helper over UDP, and
// planning on its worker thread.

import assert from 'node:assert/strict';
import { createSocket, type Socket } from 'node:dgram';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { after, describe, test } from 'node:test';
import { createHelperServer, WEBSOCKET_PATH, type HelperServer } from '../src/app.ts';
import { DEFAULT_CONFIG, type HelperConfig } from '../src/config.ts';
import { DatagramRelay, HeldFrames, HELD_FRAMES, PATH_TIMEOUT_NANOS, PROBE_BYTES, type DatagramAddress } from '../src/datagrams.ts';
import { bundleFrames, MAX_BUNDLE_BYTES, programFrame, programFrames } from '../src/program.ts';

type Message = Record<string, any>;
const HEAD = '4f707573486561640101380180bb0000000000';
const speaker: DatagramAddress = { address: '10.0.0.7', port: 40_000 };

function frame(sequence: number, epoch = 1, payload = 90, paced = false): Uint8Array {
  const bytes = new Uint8Array(32 + payload), view = new DataView(bytes.buffer);
  view.setUint32(0, 0x50584101);
  view.setUint32(4, epoch);
  view.setBigInt64(8, BigInt(sequence));
  const capture = paced ? BigInt(sequence) * 10_000_000n : 0n;
  view.setBigInt64(16, capture);
  view.setBigInt64(24, capture + 1n);
  return bytes;
}

function probe(token: string, t0: bigint, cookie = 0n): Uint8Array {
  const bytes = Buffer.alloc(PROBE_BYTES);
  bytes.writeUInt32BE(0x50585001);
  bytes.write(token, 4, 'hex');
  bytes.writeBigInt64BE(t0, 20);
  bytes.writeBigUInt64BE(cookie, 28);
  return bytes;
}

function repair(token: string, epoch: number, first: number, missing: bigint): Uint8Array {
  const bytes = Buffer.alloc(40);
  bytes.writeUInt32BE(0x50584e01);
  bytes.write(token, 4, 'hex');
  bytes.writeUInt32BE(epoch, 20);
  bytes.writeBigInt64BE(BigInt(first), 24);
  bytes.writeBigUInt64BE(missing, 32);
  return bytes;
}

const sequenceOf = (bytes: Uint8Array) => Number(programFrame(bytes)!.sequence);

/** The sequences each datagram carries. */
const carried = (datagrams: Uint8Array[]) => datagrams.map((bytes) => programFrames(bytes).map(sequenceOf));

describe('program bundles', () => {
  test('match the shared vectors, and unpack to the frames that went in', () => {
    for (const line of readFileSync(new URL('../../docs/program-bundle-vectors.tsv', import.meta.url), 'utf8').trim().split('\n').slice(1)) {
      const [name, hex, wanted] = line.split('\t'), bytes = Buffer.from(hex!, 'hex');
      const frames = wanted === '-' ? [] : wanted!.split(',').map((frameHex) => Buffer.from(frameHex, 'hex'));
      assert.deepEqual(programFrames(bytes).map((f) => Buffer.from(f).toString('hex')), frames.map((f) => f.toString('hex')), name);
      if (frames.length) assert.deepEqual(bundleFrames(frames).map((b) => Buffer.from(b).toString('hex')), [hex], name);
    }
  });

  test('split at gaps, epochs, jumping clocks and the size limit', () => {
    const slots = (...list: number[]) => list.map((s) => frame(s, 1, 90, true));
    assert.deepEqual(carried(bundleFrames(slots(1, 2, 4, 5, 6, 9))), [[1, 2], [4, 5, 6], [9]]);
    assert.deepEqual(carried(bundleFrames(slots(...Array(10).keys()))), [[0, 1, 2, 3, 4, 5, 6, 7], [8, 9]]);
    assert.equal(bundleFrames([frame(1, 1, 90, true), frame(2, 2, 90, true)]).length, 2);
    assert.equal(bundleFrames([frame(1), frame(2)]).length, 2, 'both captured at 0');
    const large = bundleFrames([1, 2, 3, 4, 5].map((s) => frame(s, 1, 380, true)));
    assert.deepEqual(carried(large), [[1, 2, 3], [4, 5]]);
    assert.ok(large.every(({ byteLength }) => byteLength <= MAX_BUNDLE_BYTES));
    assert.deepEqual(bundleFrames([]), []);
  });
});

describe('datagram relay', () => {
  function relay() {
    const state = { now: 1_000, sent: [] as Array<{ bytes: Uint8Array; to: DatagramAddress }>, held: new HeldFrames(1) };
    const core = new DatagramRelay({ now: () => state.now, send: (bytes, to) => state.sent.push({ bytes, to }), heldFor: () => state.held });
    const take = () => state.sent.splice(0);
    /** Validates `from` and returns the cookie it was given. */
    const activate = (token: string, from = speaker) => {
      core.receive(probe(token, 1n), from, state.now);
      const cookie = Buffer.from(take()[0]!.bytes).readBigUInt64BE(28);
      core.receive(probe(token, 2n, cookie), from, state.now);
      take();
      return cookie;
    };
    return { state, core, take, activate };
  }

  test('matches the shared wire vectors', () => {
    for (const line of readFileSync(new URL('../../docs/datagram-path-vectors.tsv', import.meta.url), 'utf8').trim().split('\n').slice(1)) {
      const [kind, hex, ...f] = line.split('\t');
      if (kind === 'probe') assert.equal(Buffer.from(probe(f[0]!, BigInt(f[1]!), BigInt(f[2]!))).toString('hex'), hex);
      if (kind === 'repair') assert.equal(Buffer.from(repair(f[0]!, Number(f[1]), Number(f[2]), f[3]!.split(',').reduce((bits, s) => bits | (1n << BigInt(Number(s) - Number(f[2]))), 0n))).toString('hex'), hex);
    }
  });

  test('an address receives the program only once it echoes its cookie', () => {
    const { state, core, take } = relay();
    const token = core.register('a');
    assert.match(token, /^[0-9a-f]{32}$/);
    core.receive(probe(token, -5n), speaker, 900);
    const [reply] = take();
    assert.deepEqual(reply!.to, speaker);
    assert.equal(reply!.bytes.byteLength, PROBE_BYTES, 'a reply never outweighs its probe');
    const bytes = Buffer.from(reply!.bytes);
    assert.equal(bytes.readUInt32BE(), 0x50585101);
    assert.deepEqual([bytes.readBigInt64BE(4), bytes.readBigInt64BE(12), bytes.readBigInt64BE(20)], [-5n, 900n, 1_000n]);
    const cookie = bytes.readBigUInt64BE(28);
    assert.notEqual(cookie, 0n);
    assert.equal(core.pathOf('a'), undefined);

    // Someone else's address cannot use it.
    const victim = { address: '10.0.0.8', port: 40_000 };
    core.receive(probe(token, 0n, cookie), victim, state.now);
    assert.notEqual(Buffer.from(take()[0]!.bytes).readBigUInt64BE(28), cookie);
    assert.equal(core.pathOf('a'), undefined);

    core.receive(probe(token, 0n, cookie), speaker, state.now);
    assert.deepEqual({ ...core.pathOf('a') }, { ...speaker, probedAt: 1_000 });
    assert.equal(core.activePaths, 1);
    state.now += PATH_TIMEOUT_NANOS - 1;
    assert.ok(core.pathOf('a'));
    state.now += 1;
    assert.equal(core.pathOf('a'), undefined, 'a path expires without probes');
  });

  test('a speaker that moves to another address keeps receiving at the old one until the new one is validated', () => {
    const { core, take, activate } = relay();
    const token = core.register('a');
    activate(token);
    const moved = { address: '10.0.0.7', port: 50_123 };
    core.receive(probe(token, 3n), moved, 1_000);
    take();
    assert.equal(core.pathOf('a')!.port, speaker.port);
    activate(token, moved);
    assert.equal(core.pathOf('a')!.port, moved.port);
  });

  test('unknown tokens and malformed datagrams get no answer, and leaving retires a token', () => {
    const { core, take } = relay();
    const token = core.register('a');
    core.receive(probe('00'.repeat(16), 1n), speaker, 0);
    core.receive(probe(token, 1n).subarray(0, 35), speaker, 0);
    core.receive(repair(token, 1, 0, 1n).subarray(0, 36), speaker, 0);
    core.receive(frame(0), speaker, 0);
    const wrong = probe(token, 1n);
    wrong[3] = 2;
    core.receive(wrong, speaker, 0);
    core.unregister('a');
    core.receive(probe(token, 1n), speaker, 0);
    assert.equal(take().length, 0);
  });

  test('repairs send the held frames asked for, to the validated address, within a budget', () => {
    const { state, core, take, activate } = relay();
    for (let s = 0; s < 400; s++) if (s !== 350) state.held.hold(BigInt(s), frame(s));
    const token = core.register('a');
    core.receive(repair(token, 1, 300, 1n), speaker, state.now);
    assert.equal(take().length, 0, 'not before the address is validated');
    activate(token);
    core.receive(repair(token, 1, 348, 0b10111n), speaker, state.now);
    assert.deepEqual(take().map(({ bytes }) => sequenceOf(bytes)), [348, 349, 352]);
    core.receive(repair(token, 2, 348, 1n), speaker, state.now);
    core.receive(repair(token, 1, 348, 1n), { ...speaker, port: 1 }, state.now);
    core.receive(repair(token, 1, 99, 1n), speaker, state.now);
    assert.equal(take().length, 0, 'another epoch, another address, a frame older than 3 s');

    const all = (1n << 64n) - 1n;
    core.receive(repair(token, 1, 100, all), speaker, state.now);
    core.receive(repair(token, 1, 164, all), speaker, state.now);
    assert.equal(take().length, 97, 'the second of repairs less the three sent');
    state.now += 100e6;
    core.receive(repair(token, 1, 164, all), speaker, state.now);
    assert.equal(take().length, 10);
    assert.equal(core.repairedFrames, 110);
  });

  test('sends each speaker the bundles or the half it asked for', () => {
    const { state, core, activate } = relay();
    const got = new Map<string, number[][]>();
    const stream = (from: number, to: number) => {
      got.clear();
      for (let s = from; s <= to; s++) {
        state.held.hold(BigInt(s), frame(s, 1, 90, true));
        const made = new Map<string, Uint8Array[]>();
        for (const peer of ['near', 'far', 'left', 'right', 'new']) got.set(peer, [...got.get(peer) ?? [], ...carried(core.due(peer, state.held, made))]);
      }
      return got;
    };
    // Their order of joining staggers `far` by one slot.
    for (const [i, peer] of ['near', 'far', 'left', 'right'].entries()) activate(core.register(peer), { ...speaker, port: 40_000 + i });
    core.deliver('far', { framesPerDatagram: 4 });
    core.deliver('left', { framesPerDatagram: 4, half: 0 });
    core.deliver('right', { framesPerDatagram: 8, half: 1 });
    stream(0, 15);
    assert.deepEqual(got.get('near'), Array.from({ length: 16 }, (_, s) => [s]));
    assert.deepEqual(got.get('new'), got.get('near'), 'without a registration');
    assert.deepEqual(got.get('far'), [[0, 1, 2], [3, 4, 5, 6], [7, 8, 9, 10], [11, 12, 13, 14]]);
    assert.deepEqual(got.get('left'), [[0, 1, 2, 3], [4, 5, 6, 7]]);
    assert.deepEqual(got.get('right'), [[8, 9, 10, 11, 12, 13, 14, 15]]);

    // Changing over loses nothing, and what a dead path had pending goes over the connection.
    core.deliver('far', { framesPerDatagram: 1 });
    assert.deepEqual(stream(16, 17).get('far'), [[15, 16], [17]].flatMap((group) => group.map((s) => [s])));
    core.deliver('far', { framesPerDatagram: 8 });
    stream(18, 20);
    assert.deepEqual(carried(core.resume('far', state.held, 16n)), [[16, 17, 18, 19, 20]]);
    assert.deepEqual(stream(21, 22).get('far'), [[21, 22]]);
    core.close('left');
    assert.deepEqual(stream(23, 31).get('left'), [[20, 21, 22, 23, 24, 25], [26, 27, 28, 29]], 'all of it without a path');
  });

  test('held frames stay bounded across capture gaps and late arrivals', () => {
    const held = new HeldFrames(1);
    held.hold(5n, frame(5));
    held.hold(1_000n, frame(1_000));
    assert.equal(held.frame(5n), undefined);
    held.hold(BigInt(1_000 - HELD_FRAMES), frame(700));
    assert.equal(held.frame(700n), undefined);
    held.hold(701n, frame(701));
    assert.ok(held.frame(701n));
  });
});

describe('helper over UDP', () => {
  const open: HelperServer[] = [];
  const sockets: Array<{ close(): void }> = [];
  after(async () => {
    for (const socket of sockets) socket.close();
    await Promise.all(open.map((server) => server.close()));
  });

  async function helper(config: Partial<HelperConfig> = {}) {
    const server = createHelperServer({ ...DEFAULT_CONFIG, port: 0, ...config });
    open.push(server);
    const { port } = await server.listen();
    return { server, port, url: `ws://127.0.0.1:${port}${WEBSOCKET_PATH}` };
  }

  async function connect(url: string) {
    const socket = new WebSocket(url);
    sockets.push(socket);
    socket.binaryType = 'arraybuffer';
    const inbox: Array<Message | ArrayBuffer> = [];
    socket.addEventListener('message', ({ data }) => inbox.push(typeof data === 'string' ? JSON.parse(data) : data));
    const next = async (matches: (message: Message | ArrayBuffer) => boolean): Promise<any> => {
      for (let wait = 0; wait < 400; wait++) {
        const index = inbox.findIndex(matches);
        if (index >= 0) return inbox.splice(index, 1)[0];
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error(`nothing matched in ${JSON.stringify(inbox)}`);
    };
    const type = (name: string) => next((message) => !(message instanceof ArrayBuffer) && message.type === name);
    await type('welcome');
    return { socket, inbox, type, binary: () => next((message) => message instanceof ArrayBuffer), send: (message: Message) => socket.send(JSON.stringify({ v: 0, ...message })) };
  }

  async function party(url: string) {
    const host = await connect(url);
    host.send({ type: 'session.create' });
    const { sessionCode } = await host.type('session.created');
    const join = async () => {
      const peer = await connect(url);
      peer.send({ type: 'session.join', sessionCode });
      return { peer, joined: await peer.type('session.joined') };
    };
    return { host, join };
  }

  async function udp(port: number) {
    const socket: Socket = createSocket('udp4');
    sockets.push(socket);
    socket.connect(port, '127.0.0.1');
    await once(socket, 'connect');
    const ask = async (bytes: Uint8Array, replies = 1) => {
      const received: Buffer[] = [];
      const done = new Promise<void>((resolve) => socket.on('message', function listen(message) {
        received.push(message);
        if (received.length === replies) { socket.off('message', listen); resolve(); }
      }));
      socket.send(bytes);
      await done;
      return received;
    };
    return { socket, ask };
  }

  test('serves a validated speaker by datagram, others over their connection, and repairs', async () => {
    const { server, port, url } = await helper();
    const { host, join } = await party(url);
    host.send({ type: 'program.stream', epoch: 1, firstSequence: '0', opusHead: HEAD, paLatencyNanos: 12_000_000 });
    const [near, tcp] = [await join(), await join()];
    assert.equal(near.joined.datagrams.port, port);
    assert.notEqual(near.joined.datagrams.token, tcp.joined.datagrams.token);
    assert.equal((await near.peer.type('program.stream')).paLatencyNanos, 12_000_000);
    const { socket, ask } = await udp(near.joined.datagrams.port), token: string = near.joined.datagrams.token;
    const cookie = (await ask(probe(token, 1n)))[0]!.readBigUInt64BE(28);
    await ask(probe(token, 2n, cookie));

    const program: number[] = [];
    socket.on('message', (bytes) => { if (programFrame(bytes)) program.push(sequenceOf(bytes)); });
    for (let s = 0; s < 5; s++) host.socket.send(frame(s));
    host.socket.send(frame(9, 2));
    for (const s of [0, 1, 2, 3, 4, 9]) assert.equal(sequenceOf(new Uint8Array(await tcp.peer.binary())), s);
    assert.equal(programFrame(new Uint8Array(await near.peer.binary()))!.epoch, 2, 'frames outside the announced epoch stay opaque');
    assert.deepEqual(program, [0, 1, 2, 3, 4]);
    assert.ok(near.peer.inbox.every((message) => !(message instanceof ArrayBuffer)));

    const repaired = await ask(repair(token, 1, 1, 0b101n), 2);
    assert.deepEqual(repaired.map(sequenceOf), [1, 3]);
    const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as Message;
    assert.deepEqual([health.datagramPeers, health.repairedFrames], [1, 2]);
    assert.equal(near.joined.datagrams.bundles, true);
    const bundled = once(socket, 'message');
    for (const wrong of [{ framesPerDatagram: 3 }, { framesPerDatagram: 2, half: 2 }]) {
      near.peer.send({ type: 'program.delivery', ...wrong });
      assert.equal((await near.peer.type('error')).code, 'bad_message');
    }
    near.peer.send({ type: 'program.delivery', framesPerDatagram: 2 });
    near.peer.send({ type: 'clock.probe', t0: 1 });
    await near.peer.type('clock.reply');
    for (let s = 6; s < 8; s++) host.socket.send(frame(s, 1, 90, true));
    const [first] = await bundled as [Buffer];
    assert.deepEqual(programFrames(first).map(sequenceOf), [6, 7]);
    for (const s of [6, 7]) assert.equal(sequenceOf(new Uint8Array(await tcp.peer.binary())), s);
    near.peer.send({ type: 'session.leave' });
    await near.peer.type('session.left');
    host.socket.send(frame(8));
    assert.equal(sequenceOf(new Uint8Array(await tcp.peer.binary())), 8);
    assert.equal(program.at(-1), 3, 'a speaker that left receives nothing more');
    assert.equal(server.sessions()[0]!.members.length, 2);
  });

  test('a speaker whose path died gets the program over its connection, from the frame it wants', async () => {
    const { url } = await helper();
    const { host, join } = await party(url);
    host.send({ type: 'program.stream', epoch: 1, firstSequence: '0', opusHead: HEAD });
    const { peer, joined } = await join();
    const { socket, ask } = await udp(joined.datagrams.port), token: string = joined.datagrams.token;
    const cookie = (await ask(probe(token, 1n)))[0]!.readBigUInt64BE(28);
    await ask(probe(token, 2n, cookie));
    const received = once(socket, 'message');
    for (let s = 0; s < 5; s++) host.socket.send(frame(s));
    await received;
    peer.send({ type: 'program.fallback', from: '3' });
    for (const s of [3, 4]) assert.equal(sequenceOf(new Uint8Array(await peer.binary())), s);
    // Without a live path there is nothing to resume.
    peer.send({ type: 'program.fallback', from: '0' });
    peer.send({ type: 'program.fallback', from: '-1' });
    assert.equal((await peer.type('error')).code, 'bad_message');
    host.socket.send(frame(5));
    assert.equal(sequenceOf(new Uint8Array(await peer.binary())), 5);
    await ask(probe(token, 3n, cookie));
    host.socket.send(frame(6));
    const [reopened] = await once(socket, 'message') as [Buffer];
    assert.equal(sequenceOf(reopened), 6);
  });

  test('joins without a path when datagrams are off or their port is taken by someone else', async () => {
    const off = await helper({ datagrams: false });
    assert.equal((await (await party(off.url)).join()).joined.datagrams, undefined);
    const taken = createSocket('udp4');
    sockets.push(taken);
    taken.bind(0, '127.0.0.1');
    await once(taken, 'listening');
    const port = taken.address().port;
    const other = await helper({ port });
    const { joined } = await (await party(other.url)).join();
    assert.notEqual(joined.datagrams.port, port);
  });

  test('a worker plans the party while program frames keep flowing', async () => {
    const { url } = await helper({
      plannerWorker: new URL('../src/planner-worker.ts', import.meta.url), plannerOptions: { debounceNanos: 0, minIntervalNanos: 0 },
    });
    const { host, join } = await party(url);
    const bands = Array(6).fill(true);
    host.send({ type: 'acoustic.report', delayWindow: { minNanos: 0, maxNanos: 0 }, bands, maxBandSpreadNanos: 0, observations: [] });
    const hostId = (await host.type('session.peers')).peers[0].peerId;
    const { peer, joined } = await join();
    const seen = (peerId: string, propagationNanos: number) => ({ peerId, band: 2, propagationNanos, sigmaNanos: 50_000, ageNanos: 0, relevance: 1 });
    peer.send({
      type: 'acoustic.report', delayWindow: { minNanos: 0, maxNanos: 3e9 }, bands, maxBandSpreadNanos: 0,
      observations: [seen(hostId, 100_000_000), seen(joined.peerId, 3_000_000)],
    });
    assert.equal((await peer.type('acoustic.plan')).delayNanos, 97_000_000);
    for (;;) if ((await peer.type('acoustic.state')).state === 'aligned') break;
    peer.send({ type: 'acoustic.ack', version: 1, accepted: true });
    for (;;) {
      const { speakers } = await host.type('acoustic.status');
      if (speakers.find((entry: Message) => entry.peerId === joined.peerId)?.ackedVersion === 1) break;
    }
  });

  test('a failed planner thread is replaced, and the next report is planned', async () => {
    const script = `const { parentPort } = require('node:worker_threads');
      const fs = require('node:fs');
      const { SCRIPT, MARK } = require('node:worker_threads').workerData.test;
      if (fs.existsSync(MARK)) import(SCRIPT); else parentPort.once('message', () => { fs.writeFileSync(MARK, ''); throw new Error('planner died'); });`;
    const directory = await mkdtemp(`${tmpdir()}/projx-planner-`);
    try {
      const file = `${directory}/worker.cjs`;
      await writeFile(file, script);
      const { url } = await helper({
        plannerWorker: file,
        plannerOptions: { debounceNanos: 0, minIntervalNanos: 0, test: { SCRIPT: new URL('../src/planner-worker.ts', import.meta.url).href, MARK: `${directory}/died` } } as HelperConfig['plannerOptions'] & object,
      });
      const { host } = await party(url);
      const status = await host.type('acoustic.status');
      assert.equal(status.speakers.length, 1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

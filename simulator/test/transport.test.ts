import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import test from 'node:test';
import { createHelperServer } from 'projx-node-helper/app';
import { DEFAULT_CONFIG } from 'projx-node-helper/config';
import { loadHelper } from '../src/experiments/transport-load.ts';
import { FaultyLink, ProgramHost, type LinkFaults } from '../src/experiments/transport.ts';

const HEAD = '4f707573486561640101380180bb0000000000';

/** Joins through a faulty link, opens the datagram path when it can, and counts the program frames of each path. */
async function listen(faults: LinkFaults, frames: number): Promise<{ link: FaultyLink; byDatagram: Set<number>; overControl: Set<number> }> {
  const helper = createHelperServer({ ...DEFAULT_CONFIG, port: 0 });
  const { port } = await helper.listen();
  const host = await ProgramHost.open(port), link = await FaultyLink.open(port, faults);
  const byDatagram = new Set<number>(), overControl = new Set<number>();
  const socket = createSocket('udp4'), control = new WebSocket(`ws://127.0.0.1:${link.controlPort}/ws`);
  control.binaryType = 'arraybuffer';
  let probes: ReturnType<typeof setInterval> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      control.addEventListener('error', () => reject(new Error('no helper')));
      control.addEventListener('message', ({ data }) => {
        if (data instanceof ArrayBuffer) {
          overControl.add(Number(new DataView(data).getBigInt64(8)));
          return;
        }
        const message = JSON.parse(String(data)) as { type: string; datagrams: { port: number; token: string } };
        if (message.type === 'welcome') control.send(JSON.stringify({ v: 0, type: 'session.join', sessionCode: host.sessionCode }));
        if (message.type !== 'session.joined') return;
        assert.notEqual(message.datagrams.port, port, 'the offer names the link');
        const probe = Buffer.alloc(36);
        probe.writeUInt32BE(0x50585001);
        probe.write(message.datagrams.token, 4, 'hex');
        socket.on('message', (bytes) => {
          if (bytes.readUInt32BE(0) === 0x50585101) bytes.copy(probe, 28, 28);
          else byDatagram.add(Number(bytes.readBigInt64BE(8)));
        });
        probes = setInterval(() => socket.send(probe, message.datagrams.port, '127.0.0.1'), 20);
        resolve();
      });
    });
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    const start = performance.now();
    host.stream(Array.from({ length: frames }, () => Buffer.alloc(40, 1)), HEAD, () => Math.round((performance.now() - start) * 1e6));
    await new Promise((resolve) => { setTimeout(resolve, 10 * frames + 300); });
    return { link, byDatagram, overControl };
  } finally {
    clearInterval(probes);
    control.close();
    socket.close();
    await once(socket, 'close').catch(() => {});
    host.close();
    link.close();
    await helper.close();
  }
}

const faults = { name: '', seed: 5, latencyMs: { fixed: 1, jitter: 1 }, loss: 0 };

test('a clean link carries the program by datagram, and a blocked one over the control connection', async () => {
  const [clean, blocked] = await Promise.all([listen(faults, 100), listen({ ...faults, outageS: [0, Infinity] }, 100)]);
  assert.equal(clean.byDatagram.size, 100);
  assert.equal(clean.overControl.size, 0);
  assert.equal(clean.link.lost, 0);
  assert.equal(blocked.byDatagram.size, 0);
  assert.equal(blocked.overControl.size, 100);
  for (const { link, byDatagram, overControl } of [clean, blocked]) assert.deepEqual([...link.delivered].sort(), [...byDatagram, ...overControl].sort());
});

test('a lossy link loses the share it is told to, and knows which frames arrived', async () => {
  const { link, byDatagram } = await listen({ ...faults, loss: 0.2 }, 300);
  assert.ok(byDatagram.size > 200 && byDatagram.size < 275, `${byDatagram.size} of 300`);
  assert.ok([...byDatagram].every((sequence) => link.delivered.has(sequence)));
});

test('the load trial serves every speaker by datagram while the planner solves', async () => {
  const load = await loadHelper(6, true, 160);
  assert.equal(load.datagramPeers, 6);
  assert.ok(load.solves >= 1);
  assert.equal(load.latenessMs.length, 6 * 60);
  assert.ok(load.latenessMs.every((ms) => ms > -1));
});

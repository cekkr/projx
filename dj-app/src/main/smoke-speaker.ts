// The smoke test's speaker: joins the live party over the network like a phone and collects the program it is sent.

import { createSocket } from 'node:dgram';
import WebSocket from 'ws';
import type { SmokeListening } from '../shared/ipc.ts';

const TIMEOUT_MS = 8_000;
/** Probe layout and formats: docs/PROTOCOL.md §10.8. */
const PROBE_FORMAT = 0x50585001;
const REPLY_FORMAT = 0x50585101;

export function listenAsSpeaker(url: string, sessionCode: string, frames: number): Promise<SmokeListening> {
  return new Promise((resolve, reject) => {
    const control = new WebSocket(url);
    const socket = createSocket('udp4');
    const datagrams: Uint8Array<ArrayBuffer>[] = [];
    let stream: SmokeListening['stream'] | undefined;
    let overControl = 0;
    let token: Buffer | undefined;
    let cookie = 0n;
    const finish = (error?: Error) => {
      clearTimeout(timer);
      clearInterval(probing);
      control.terminate();
      socket.close();
      if (stream && !error) resolve({ stream, datagrams, overControl });
      else reject(error ?? new Error('no program announcement'));
    };
    const timer = setTimeout(() => finish(new Error(`${datagrams.length} of ${frames} frames arrived`)), TIMEOUT_MS);
    const probe = () => {
      if (!token) return;
      const bytes = Buffer.alloc(36);
      bytes.writeUInt32BE(PROBE_FORMAT);
      token.copy(bytes, 4);
      bytes.writeBigUInt64BE(cookie, 28);
      socket.send(bytes);
    };
    const probing = setInterval(probe, 100);
    control.on('error', finish);
    control.on('message', (data, isBinary) => {
      if (isBinary) {
        overControl++;
        return;
      }
      const message = JSON.parse(data.toString());
      if (message.type === 'welcome') control.send(JSON.stringify({ v: 0, type: 'session.join', sessionCode, name: 'Smoke' }));
      if (message.type === 'error') finish(new Error(message.message));
      if (message.type === 'program.stream') stream = message;
      if (message.type === 'session.joined' && message.datagrams) {
        token = Buffer.from(message.datagrams.token, 'hex');
        socket.connect(message.datagrams.port, new URL(url).hostname, probe);
      }
    });
    socket.on('error', finish);
    socket.on('message', (bytes) => {
      if (bytes.readUInt32BE() === REPLY_FORMAT) {
        if (cookie === 0n) {
          cookie = bytes.readBigUInt64BE(28);
          probe();
        }
        return;
      }
      datagrams.push(new Uint8Array(bytes));
      if (datagrams.length === frames) finish();
    });
  });
}

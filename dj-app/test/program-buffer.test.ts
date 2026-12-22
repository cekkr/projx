import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createProgramBuffer, ProgramBufferReader, ProgramBufferWriter } from '../src/renderer/audio/program-buffer.ts';
import { isProgramLayout, joinPackets, PROGRAM_FORMATS } from '../src/shared/program-layout.ts';

function captureAt(sampleRate: number, channels = 1) {
  const buffer = createProgramBuffer(sampleRate, channels);
  const writer = new ProgramBufferWriter(buffer);
  const reader = new ProgramBufferReader(buffer);
  const read = () => {
    const packets: Array<{ sequence: number; samples: number[] }> = [];
    while (reader.read((sequence, samples) => packets.push({ sequence, samples: [...samples] }))) {
      // Drain complete packets.
    }
    return packets;
  };
  return { writer, read, size: buffer.framesPerPacket };
}

test('collects 10 ms frames across render blocks at 44.1 and 48 kHz', () => {
  for (const sampleRate of [44_100, 48_000]) {
    const { writer, read, size } = captureAt(sampleRate);
    for (let first = 128; first < 4 * size; first += 128) {
      writer.write([Float32Array.from({ length: 128 }, (_, i) => first + i)], first, 128);
    }
    const packets = read();
    assert.deepEqual(packets.map(({ sequence }) => sequence), [1, 2, 3]);
    for (const { sequence, samples } of packets) {
      assert.deepEqual(samples, Array.from({ length: size }, (_, i) => sequence * size + i));
    }
  }
});

test('a full buffer preserves unread audio and skips whole sequence positions', () => {
  const { writer, read, size } = captureAt(48_000);
  for (let seq = 0; seq < 20; seq++) {
    writer.write([new Float32Array(size).fill(seq)], seq * size, size);
  }
  // Free slots partway into a frame which began while the buffer was full.
  writer.write(undefined, 20 * size, 128);
  const beforeGap = read();
  assert.ok(beforeGap.length > 0 && beforeGap.length < 20);
  for (const [index, packet] of beforeGap.entries()) {
    assert.equal(packet.sequence, index);
    assert.ok(packet.samples.every((sample) => sample === index));
  }
  writer.write(undefined, 20 * size + 128, size - 128);
  assert.deepEqual(read(), []);
  writer.write(undefined, 21 * size, size);
  assert.deepEqual(read(), [{ sequence: 21, samples: Array<number>(size).fill(0) }]);
});

test('a render discontinuity discards the partial frame', () => {
  const { writer, read, size } = captureAt(48_000);
  writer.write([new Float32Array(128).fill(1)], 0, 128);
  writer.write(undefined, 256, 2 * size - 256);
  assert.deepEqual(read(), [{ sequence: 1, samples: Array<number>(size).fill(0) }]);
});

test('keeps the channels of a frame apart and fills missing ones with silence', () => {
  const { writer, read, size } = captureAt(48_000, 6);
  for (let first = 0; first < size; first += 120) {
    // The mix supplies four of six channels.
    writer.write(Array.from({ length: 4 }, (_, c) => Float32Array.from({ length: 120 }, (_, i) => (c + 1) * 1_000 + first + i)), first, 120);
  }
  const [frame] = read();
  assert.equal(frame!.samples.length, 6 * size);
  for (let c = 0; c < 6; c++) {
    assert.deepEqual(frame!.samples.slice(c * size, (c + 1) * size), Array.from({ length: size }, (_, i) => c < 4 ? (c + 1) * 1_000 + i : 0));
  }
});

test('frames the packets of a slot as the shared surround vectors do', () => {
  const rows = readFileSync(new URL('../../docs/surround-payload-vectors.tsv', import.meta.url), 'utf8').trim().split('\n').slice(1).map((row) => row.split('\t'));
  const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
  const valid = rows.filter(([, front]) => front !== '-');
  assert.ok(valid.length > 0);
  for (const [payload, ...packets] of valid) assert.equal(Buffer.from(joinPackets(packets.map(bytes))).toString('hex'), payload);
  assert.equal(Buffer.from(joinPackets([bytes('f401')])).toString('hex'), 'f401');
  assert.throws(() => joinPackets([bytes('f4'), bytes('')]), RangeError);
  for (const format of Object.values(PROGRAM_FORMATS)) assert.equal(format.bitrates.length * format.channelsPerStream, format.channels);
  assert.ok(isProgramLayout('surround') && !isProgramLayout('toString') && !isProgramLayout(2));
});

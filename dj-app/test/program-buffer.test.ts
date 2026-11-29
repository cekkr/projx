import assert from 'node:assert/strict';
import test from 'node:test';
import { createProgramBuffer, ProgramBufferReader, ProgramBufferWriter } from '../src/renderer/audio/program-buffer.ts';

function captureAt(sampleRate: number) {
  const buffer = createProgramBuffer(sampleRate);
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
      writer.write(Float32Array.from({ length: 128 }, (_, i) => first + i), first, 128);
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
    writer.write(new Float32Array(size).fill(seq), seq * size, size);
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
  writer.write(new Float32Array(128).fill(1), 0, 128);
  writer.write(undefined, 256, 2 * size - 256);
  assert.deepEqual(read(), [{ sequence: 1, samples: Array<number>(size).fill(0) }]);
});

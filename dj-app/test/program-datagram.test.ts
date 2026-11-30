import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { encodeProgramDatagram, parseProgramDatagram } from '../src/shared/program-datagram.ts';

const rows = readFileSync(new URL('../../docs/program-datagram-vectors.tsv', import.meta.url), 'utf8')
  .trimEnd().split('\n').slice(1);

test('program datagrams match the shared byte vectors', () => {
  for (const row of rows) {
    const [name, wire, epoch, sequence, capture, presentation, payload] = row.split('\t');
    const datagram = Buffer.from(wire!, 'hex');
    const parsed = parseProgramDatagram(datagram);
    if (epoch === 'reject') {
      assert.equal(parsed, undefined, name);
      continue;
    }
    const frame = {
      epoch: Number(epoch),
      sequence: BigInt(sequence!),
      captureReferenceNanos: BigInt(capture!),
      presentationReferenceNanos: BigInt(presentation!),
      payload: new Uint8Array(Buffer.from(payload!, 'hex')),
    };
    assert.deepEqual(parsed, frame, name);
    assert.deepEqual(encodeProgramDatagram(frame), new Uint8Array(datagram), name);
  }
});

test('program datagram writer rejects invalid values and bounds the payload', () => {
  const frame = {
    epoch: 1, sequence: 0n, captureReferenceNanos: -1n, presentationReferenceNanos: 0n,
    payload: new Uint8Array(992).fill(0xff),
  };
  const largest = encodeProgramDatagram(frame);
  assert.equal(largest?.length, 1_024);
  assert.deepEqual(parseProgramDatagram(largest!), frame);
  const oversized = new Uint8Array(1_025);
  oversized.set(largest!);
  assert.equal(parseProgramDatagram(oversized), undefined);

  for (const changes of [
    { epoch: 0 }, { epoch: 0x1_0000_0000 }, { epoch: 1.5 },
    { sequence: -1n }, { sequence: 1n << 63n },
    { captureReferenceNanos: -(1n << 63n) - 1n }, { presentationReferenceNanos: 1n << 63n },
    { presentationReferenceNanos: -2n }, { payload: new Uint8Array(0) }, { payload: new Uint8Array(993) },
  ]) {
    assert.equal(encodeProgramDatagram({ ...frame, ...changes }), undefined);
  }
});

test('the parser accepts a byte view and owns a copy of its payload', () => {
  const frame = {
    epoch: 7, sequence: 5n, captureReferenceNanos: 10n, presentationReferenceNanos: 20n,
    payload: Uint8Array.of(0xff),
  };
  const datagram = encodeProgramDatagram(frame)!;
  const buffer = Buffer.alloc(datagram.length + 3);
  buffer.set(datagram, 1);
  const view = buffer.subarray(1, 1 + datagram.length);
  const parsed = parseProgramDatagram(view);
  view.fill(0);
  assert.deepEqual(parsed, frame);
});

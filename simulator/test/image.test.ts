import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { crc32, encodeGif, encodePng, lzw, Raster, textWidth } from '../src/results/image.ts';

test('crc32 matches the reference check value', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('a PNG carries the raster row by row, with valid chunk checksums', () => {
  const raster = new Raster(3, 2, [10, 20, 30]);
  raster.blend(1, 0, [200, 100, 50]);
  const png = encodePng(raster);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunks = new Map<string, Uint8Array>();
  const view = new DataView(png.buffer, png.byteOffset);
  for (let offset = 8; offset < png.length;) {
    const length = view.getUint32(offset);
    const type = new TextDecoder().decode(png.subarray(offset + 4, offset + 8));
    assert.equal(view.getUint32(offset + 8 + length), crc32(png.subarray(offset + 4, offset + 8 + length)), `${type} checksum`);
    chunks.set(type, png.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }
  const header = new DataView(chunks.get('IHDR')!.buffer, chunks.get('IHDR')!.byteOffset);
  assert.deepEqual([header.getUint32(0), header.getUint32(4)], [3, 2]);
  assert.ok(chunks.has('IEND'));
  const rows = inflateSync(chunks.get('IDAT')!);
  assert.deepEqual([...rows], [0, 10, 20, 30, 200, 100, 50, 10, 20, 30, 0, 10, 20, 30, 10, 20, 30, 10, 20, 30]);
});

/** A GIF LZW decoder, the reverse of `lzw`, for the tests. */
function unlzw(data: Uint8Array, minCodeSize: number): number[] {
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  let codeSize = minCodeSize + 1;
  let table: number[][] = [];
  const reset = () => {
    table = Array.from({ length: clear + 2 }, (_, k) => [k]);
    codeSize = minCodeSize + 1;
  };
  reset();
  const out: number[] = [];
  let previous: number[] | null = null;
  let bit = 0;
  while (bit + codeSize <= data.length * 8) {
    let code = 0;
    for (let b = 0; b < codeSize; b++, bit++) code |= ((data[bit >> 3]! >> (bit & 7)) & 1) << b;
    if (code === clear) {
      reset();
      previous = null;
      continue;
    }
    if (code === end) break;
    const entry: number[] = code < table.length ? table[code]! : [...previous!, previous![0]!];
    out.push(...entry);
    if (previous) table.push([...previous, entry[0]!]);
    previous = entry;
    if (table.length === 1 << codeSize && codeSize < 12) codeSize++;
  }
  return out;
}

test('LZW round-trips long, repetitive and random index streams', () => {
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 200;
  for (const indices of [
    Uint8Array.from({ length: 5_000 }, (_, k) => (k >> 6) % 3),
    Uint8Array.from({ length: 20_000 }, random),
    Uint8Array.of(4),
  ]) {
    assert.deepEqual(unlzw(lzw(indices, 8), 8), [...indices]);
  }
});

test('an animated GIF loops, keeps each frame, and marks unchanged pixels transparent', () => {
  const first = new Raster(4, 3, [0, 0, 0]);
  const second = first.clone();
  second.blend(2, 1, [255, 0, 0]);
  const gif = encodeGif([first, second], 5, 100);
  assert.equal(new TextDecoder().decode(gif.subarray(0, 6)), 'GIF89a');
  assert.equal(gif.at(-1), 0x3b);
  assert.ok(new TextDecoder('latin1').decode(gif).includes('NETSCAPE2.0'));
  // Walk the blocks after the header, the palette and the loop extension.
  let offset = 13 + 256 * 3 + 19;
  const frames: Array<{ delay: number; transparent: boolean; pixels: number[] }> = [];
  let control = { delay: 0, transparent: false };
  while (gif[offset] !== 0x3b) {
    if (gif[offset] === 0x21 && gif[offset + 1] === 0xf9) {
      control = { delay: gif[offset + 4]! | (gif[offset + 5]! << 8), transparent: (gif[offset + 3]! & 1) === 1 };
      offset += 8;
    } else if (gif[offset] === 0x2c) {
      offset += 10;
      const minCodeSize = gif[offset++]!;
      const data: number[] = [];
      while (gif[offset] !== 0) {
        const size = gif[offset]!;
        data.push(...gif.subarray(offset + 1, offset + 1 + size));
        offset += size + 1;
      }
      offset++;
      frames.push({ ...control, pixels: unlzw(Uint8Array.from(data), minCodeSize) });
    } else {
      assert.fail(`unexpected block 0x${gif[offset]!.toString(16)}`);
    }
  }
  assert.equal(frames.length, 2);
  assert.deepEqual(frames.map((frame) => [frame.delay, frame.transparent]), [[5, false], [100, true]]);
  const palette = (index: number) => [...gif.subarray(13 + index * 3, 16 + index * 3)];
  assert.equal(frames[0]!.pixels.length, 12);
  assert.ok(frames[0]!.pixels.every((index) => palette(index).every((value) => value < 16)));
  assert.deepEqual(frames[1]!.pixels.map((index, k) => (index === 255 ? '.' : k)).filter((value) => value !== '.'), [6]);
  assert.ok(palette(frames[1]!.pixels[6]!)[0]! > 240);
});

test('text is drawn in the 5 × 7 font, six pixels per character', () => {
  const raster = new Raster(20, 9);
  assert.equal(raster.text(1, 1, 'I1', [255, 255, 255]), textWidth('I1'));
  assert.equal(textWidth('I1'), 12);
  // The I's stem: the middle column, rows 1–5 of the glyph.
  for (let row = 2; row <= 6; row++) assert.deepEqual(raster.get(3, row), [255, 255, 255]);
  assert.deepEqual(raster.get(0, 0), [0, 0, 0]);
});

test('a ring can fade with the angle, and is not drawn where its alpha is zero', () => {
  const raster = new Raster(21, 21);
  // Only the eastern half (screen angles within ±90° of east).
  raster.ring(10, 10, 6, [255, 255, 255], (angle) => (Math.cos(angle) > 0 ? 1 : 0));
  assert.deepEqual(raster.get(16, 10), [255, 255, 255]);
  assert.deepEqual(raster.get(4, 10), [0, 0, 0]);
});

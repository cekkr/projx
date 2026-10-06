// Raster images for the reference maps in docs/graph: an RGBA raster with a few drawing primitives
// (rectangles, lines, circles, a 5 × 7 pixel font), a PNG encoder (node:zlib's deflate) and an
// animated GIF encoder (median-cut palette, LZW, unchanged pixels transparent after the first frame).
// Pure: no file system; the same pixels give the same bytes.

import { deflateSync } from 'node:zlib';

export type Rgb = readonly [number, number, number];

export class Raster {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;

  constructor(width: number, height: number, background: Rgb = [0, 0, 0]) {
    this.width = width;
    this.height = height;
    this.data = new Uint8Array(width * height * 4);
    this.fill(background);
  }

  fill(color: Rgb): void {
    for (let k = 0; k < this.width * this.height; k++) this.data.set([color[0], color[1], color[2], 255], k * 4);
  }

  /** Blends `color` over the pixel with opacity `alpha` (0–1). Outside the raster does nothing. */
  blend(x: number, y: number, color: Rgb, alpha = 1): void {
    const px = Math.round(x);
    const py = Math.round(y);
    if (px < 0 || py < 0 || px >= this.width || py >= this.height || alpha <= 0) return;
    const k = (py * this.width + px) * 4;
    const a = Math.min(1, alpha);
    for (let c = 0; c < 3; c++) this.data[k + c] = Math.round(this.data[k + c]! * (1 - a) + color[c]! * a);
  }

  get(x: number, y: number): Rgb {
    const k = (y * this.width + x) * 4;
    return [this.data[k]!, this.data[k + 1]!, this.data[k + 2]!];
  }

  rect(x: number, y: number, width: number, height: number, color: Rgb, alpha = 1): void {
    for (let j = Math.max(0, Math.floor(y)); j < Math.min(this.height, Math.ceil(y + height)); j++) {
      for (let i = Math.max(0, Math.floor(x)); i < Math.min(this.width, Math.ceil(x + width)); i++) this.blend(i, j, color, alpha);
    }
  }

  /** A line `thickness` pixels wide; `dash` draws every other `dash` pixels. */
  line(x0: number, y0: number, x1: number, y1: number, color: Rgb, alpha = 1, thickness = 1, dash = 0): void {
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
    const half = (thickness - 1) / 2;
    for (let s = 0; s <= steps; s++) {
      if (dash > 0 && Math.floor(s / dash) % 2 === 1) continue;
      const x = x0 + ((x1 - x0) * s) / steps;
      const y = y0 + ((y1 - y0) * s) / steps;
      for (let dy = -half; dy <= half; dy++) for (let dx = -half; dx <= half; dx++) this.blend(x + dx, y + dy, color, alpha);
    }
  }

  disc(cx: number, cy: number, radius: number, color: Rgb, alpha = 1): void {
    for (let j = Math.floor(cy - radius); j <= Math.ceil(cy + radius); j++) {
      for (let i = Math.floor(cx - radius); i <= Math.ceil(cx + radius); i++) {
        if ((i - cx) ** 2 + (j - cy) ** 2 <= radius * radius) this.blend(i, j, color, alpha);
      }
    }
  }

  /** A ring; `alpha` may vary with the angle (radians, screen axes: 0 east, π/2 south). */
  ring(cx: number, cy: number, radius: number, color: Rgb, alpha: number | ((angle: number) => number) = 1, thickness = 1): void {
    const steps = Math.max(12, Math.ceil(2 * Math.PI * radius));
    for (let s = 0; s < steps; s++) {
      const angle = (2 * Math.PI * s) / steps;
      const a = typeof alpha === 'number' ? alpha : alpha(angle);
      if (!(a > 0)) continue;
      for (let t = 0; t < thickness; t++) this.blend(cx + (radius + t) * Math.cos(angle), cy + (radius + t) * Math.sin(angle), color, a);
    }
  }

  /** Text in the 5 × 7 font, `scale` pixels per font pixel; returns the width drawn. */
  text(x: number, y: number, value: string, color: Rgb, scale = 1): number {
    let cursor = x;
    for (const char of value) {
      const glyph = GLYPHS[char] ?? GLYPHS[char.toUpperCase()] ?? GLYPHS['?']!;
      for (let row = 0; row < 7; row++) {
        for (let col = 0; col < 5; col++) {
          if (glyph[row]![col] === '#') this.rect(cursor + col * scale, y + row * scale, scale, scale, color);
        }
      }
      cursor += 6 * scale;
    }
    return cursor - x;
  }

  /** Copies `source` with its top-left corner at (x, y). */
  paste(source: Raster, x: number, y: number): void {
    for (let j = 0; j < source.height; j++) {
      const ty = y + j;
      if (ty < 0 || ty >= this.height) continue;
      for (let i = 0; i < source.width; i++) {
        const tx = x + i;
        if (tx < 0 || tx >= this.width) continue;
        this.data.set(source.data.subarray((j * source.width + i) * 4, (j * source.width + i) * 4 + 4), (ty * this.width + tx) * 4);
      }
    }
  }

  clone(): Raster {
    const copy = new Raster(this.width, this.height);
    copy.data.set(this.data);
    return copy;
  }
}

/** Width of `value` in the 5 × 7 font at `scale`. */
export function textWidth(value: string, scale = 1): number {
  return [...value].length * 6 * scale;
}

// ---- PNG ---------------------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** An 8-bit RGB PNG (the alpha channel is dropped: every map is opaque). */
export function encodePng(raster: Raster): Uint8Array {
  const { width, height, data } = raster;
  const rows = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const offset = y * (1 + width * 3);
    rows[offset] = 0; // filter: none
    for (let x = 0; x < width; x++) rows.set(data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3), offset + 1 + x * 3);
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, 2, 0, 0, 0], 8); // 8 bits, truecolour, deflate, adaptive filtering, no interlace
  return concat([
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk('IHDR', header),
    chunk('IDAT', new Uint8Array(deflateSync(rows, { level: 9 }))),
    chunk('IEND', new Uint8Array(0)),
  ]);
}

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

// ---- GIF ---------------------------------------------------------------------------------------

/** The transparent index of every frame after the first (pixels unchanged since the frame before). */
const TRANSPARENT = 255;

/**
 * An animated GIF that loops forever, every frame shown `delayCs` hundredths of a second (the last
 * `holdLastCs`, when given). One palette of at most 255 colours (median cut over every frame, each colour
 * weighted by the square root of its pixel count).
 */
export function encodeGif(frames: readonly Raster[], delayCs: number, holdLastCs = delayCs): Uint8Array {
  if (frames.length === 0) throw new Error('encodeGif: no frames');
  const { width, height } = frames[0]!;
  const palette = medianCut(frames, 255);
  const lookup = new Map<number, number>();
  const indexOf = (r: number, g: number, b: number) => {
    const key = (r << 16) | (g << 8) | b;
    let index = lookup.get(key);
    if (index === undefined) {
      let best = Infinity;
      index = 0;
      for (let p = 0; p < palette.length; p++) {
        const [pr, pg, pb] = palette[p]!;
        const distance = 2 * (r - pr) ** 2 + 4 * (g - pg) ** 2 + 3 * (b - pb) ** 2;
        if (distance < best) {
          best = distance;
          index = p;
        }
      }
      lookup.set(key, index);
    }
    return index;
  };
  const parts: Uint8Array[] = [];
  const screen = new Uint8Array(7);
  const view = new DataView(screen.buffer);
  view.setUint16(0, width, true);
  view.setUint16(2, height, true);
  screen.set([0xf7, 0, 0], 4); // global colour table of 256 entries
  parts.push(new TextEncoder().encode('GIF89a'), screen);
  const table = new Uint8Array(256 * 3);
  palette.forEach((color, p) => table.set(color, p * 3));
  parts.push(table);
  // NETSCAPE2.0: loop forever.
  parts.push(Uint8Array.of(0x21, 0xff, 0x0b, ...new TextEncoder().encode('NETSCAPE2.0'), 0x03, 0x01, 0x00, 0x00, 0x00));
  let previous: Uint8Array | null = null;
  frames.forEach((frame, f) => {
    if (frame.width !== width || frame.height !== height) throw new Error('encodeGif: frames differ in size');
    const indices = new Uint8Array(width * height);
    const current = new Uint8Array(width * height);
    for (let k = 0; k < width * height; k++) {
      current[k] = indexOf(frame.data[k * 4]!, frame.data[k * 4 + 1]!, frame.data[k * 4 + 2]!);
      indices[k] = previous && previous[k] === current[k] ? TRANSPARENT : current[k]!;
    }
    previous = current;
    const delay = f === frames.length - 1 ? holdLastCs : delayCs;
    // Graphic control: leave the frame in place, transparent index after the first frame.
    parts.push(Uint8Array.of(0x21, 0xf9, 0x04, 0x04 | (f > 0 ? 1 : 0), delay & 0xff, delay >> 8, TRANSPARENT, 0x00));
    const descriptor = new Uint8Array(10);
    const d = new DataView(descriptor.buffer);
    descriptor[0] = 0x2c;
    d.setUint16(5, width, true);
    d.setUint16(7, height, true);
    parts.push(descriptor, Uint8Array.of(8), ...subBlocks(lzw(indices, 8)), Uint8Array.of(0));
  });
  parts.push(Uint8Array.of(0x3b));
  return concat(parts);
}

/** GIF's variable-width LZW, codes packed least significant bit first. */
export function lzw(indices: Uint8Array, minCodeSize: number): Uint8Array {
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  let codeSize = minCodeSize + 1;
  const emit = (code: number) => {
    buffer |= code << bits;
    bits += codeSize;
    while (bits >= 8) {
      out.push(buffer & 0xff);
      buffer >>>= 8;
      bits -= 8;
    }
  };
  let dictionary = new Map<number, number>();
  let next = end + 1;
  emit(clear);
  let prefix = indices[0]!;
  for (let k = 1; k < indices.length; k++) {
    const symbol = indices[k]!;
    const key = (prefix << 8) | symbol;
    const found = dictionary.get(key);
    if (found !== undefined) {
      prefix = found;
      continue;
    }
    emit(prefix);
    if (next < 4096) {
      dictionary.set(key, next++);
      if (next > 1 << codeSize && codeSize < 12) codeSize++;
    } else {
      emit(clear);
      dictionary = new Map();
      next = end + 1;
      codeSize = minCodeSize + 1;
    }
    prefix = symbol;
  }
  emit(prefix);
  emit(end);
  if (bits > 0) out.push(buffer & 0xff);
  return Uint8Array.from(out);
}

function subBlocks(data: Uint8Array): Uint8Array[] {
  const blocks: Uint8Array[] = [];
  for (let offset = 0; offset < data.length; offset += 255) {
    const size = Math.min(255, data.length - offset);
    const block = new Uint8Array(size + 1);
    block[0] = size;
    block.set(data.subarray(offset, offset + size), 1);
    blocks.push(block);
  }
  return blocks;
}

/** Median cut over the frames' colours (counted at 5 bits per channel), at most `count` colours. */
function medianCut(frames: readonly Raster[], count: number): Rgb[] {
  const histogram = new Map<number, number>();
  for (const frame of frames) {
    for (let k = 0; k < frame.data.length; k += 4) {
      const key = ((frame.data[k]! >> 3) << 10) | ((frame.data[k + 1]! >> 3) << 5) | (frame.data[k + 2]! >> 3);
      histogram.set(key, (histogram.get(key) ?? 0) + 1);
    }
  }
  type Entry = { color: Rgb; weight: number };
  // Each colour weighs the square root of its pixel count: a large uniform background still gets most
  // of the palette's precision, but colours few pixels carry (a faint sound front, a thin line) keep
  // entries of their own instead of being averaged into the background.
  const entries: Entry[] = [...histogram].sort(([a], [b]) => a - b)
    .map(([key, count]) => ({ color: [((key >> 10) << 3) + 4, (((key >> 5) & 31) << 3) + 4, ((key & 31) << 3) + 4], weight: Math.sqrt(count) }));
  if (entries.length <= count) return entries.map((entry) => entry.color);
  let boxes: Entry[][] = [entries];
  while (boxes.length < count) {
    let widest = -1;
    let channel = 0;
    let span = 0;
    boxes.forEach((box, b) => {
      if (box.length < 2) return;
      for (let c = 0; c < 3; c++) {
        const values = box.map((entry) => entry.color[c]!);
        const range = Math.max(...values) - Math.min(...values);
        if (range > span) {
          span = range;
          widest = b;
          channel = c;
        }
      }
    });
    if (widest < 0) break;
    const box = [...boxes[widest]!].sort((a, b) => a.color[channel]! - b.color[channel]!);
    const total = box.reduce((sum, entry) => sum + entry.weight, 0);
    let running = 0;
    let cut = 1;
    for (; cut < box.length - 1; cut++) {
      running += box[cut - 1]!.weight;
      if (running >= total / 2) break;
    }
    boxes = [...boxes.slice(0, widest), box.slice(0, cut), box.slice(cut), ...boxes.slice(widest + 1)];
  }
  return boxes.map((box) => {
    const total = box.reduce((sum, entry) => sum + entry.weight, 0);
    return [0, 1, 2].map((c) => Math.round(box.reduce((sum, entry) => sum + entry.color[c]! * entry.weight, 0) / total)) as unknown as Rgb;
  });
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// ---- 5 × 7 font --------------------------------------------------------------------------------

const GLYPH_ROWS: Record<string, string> = {
  A: '.###.|#...#|#...#|#####|#...#|#...#|#...#', B: '####.|#...#|#...#|####.|#...#|#...#|####.',
  C: '.###.|#...#|#....|#....|#....|#...#|.###.', D: '####.|#...#|#...#|#...#|#...#|#...#|####.',
  E: '#####|#....|#....|####.|#....|#....|#####', F: '#####|#....|#....|####.|#....|#....|#....',
  G: '.###.|#...#|#....|#.###|#...#|#...#|.####', H: '#...#|#...#|#...#|#####|#...#|#...#|#...#',
  I: '.###.|..#..|..#..|..#..|..#..|..#..|.###.', J: '..###|...#.|...#.|...#.|...#.|#..#.|.##..',
  K: '#...#|#..#.|#.#..|##...|#.#..|#..#.|#...#', L: '#....|#....|#....|#....|#....|#....|#####',
  M: '#...#|##.##|#.#.#|#.#.#|#...#|#...#|#...#', N: '#...#|#...#|##..#|#.#.#|#..##|#...#|#...#',
  O: '.###.|#...#|#...#|#...#|#...#|#...#|.###.', P: '####.|#...#|#...#|####.|#....|#....|#....',
  Q: '.###.|#...#|#...#|#...#|#.#.#|#..#.|.##.#', R: '####.|#...#|#...#|####.|#.#..|#..#.|#...#',
  S: '.####|#....|#....|.###.|....#|....#|####.', T: '#####|..#..|..#..|..#..|..#..|..#..|..#..',
  U: '#...#|#...#|#...#|#...#|#...#|#...#|.###.', V: '#...#|#...#|#...#|#...#|#...#|.#.#.|..#..',
  W: '#...#|#...#|#...#|#.#.#|#.#.#|#.#.#|.#.#.', X: '#...#|#...#|.#.#.|..#..|.#.#.|#...#|#...#',
  Y: '#...#|#...#|.#.#.|..#..|..#..|..#..|..#..', Z: '#####|....#|...#.|..#..|.#...|#....|#####',
  0: '.###.|#...#|#..##|#.#.#|##..#|#...#|.###.', 1: '..#..|.##..|..#..|..#..|..#..|..#..|.###.',
  2: '.###.|#...#|....#|...#.|..#..|.#...|#####', 3: '#####|...#.|..#..|...#.|....#|#...#|.###.',
  4: '...#.|..##.|.#.#.|#..#.|#####|...#.|...#.', 5: '#####|#....|####.|....#|....#|#...#|.###.',
  6: '..##.|.#...|#....|####.|#...#|#...#|.###.', 7: '#####|....#|...#.|..#..|.#...|.#...|.#...',
  8: '.###.|#...#|#...#|.###.|#...#|#...#|.###.', 9: '.###.|#...#|#...#|.####|....#|...#.|.##..',
  ' ': '.....|.....|.....|.....|.....|.....|.....', '.': '.....|.....|.....|.....|.....|.##..|.##..',
  ',': '.....|.....|.....|.....|.##..|..#..|.#...', ':': '.....|.##..|.##..|.....|.##..|.##..|.....',
  '-': '.....|.....|.....|.###.|.....|.....|.....', '+': '.....|..#..|..#..|#####|..#..|..#..|.....',
  '/': '....#|....#|...#.|..#..|.#...|#....|#....', '(': '...#.|..#..|.#...|.#...|.#...|..#..|...#.',
  ')': '.#...|..#..|...#.|...#.|...#.|..#..|.#...', '%': '##...|##..#|...#.|..#..|.#...|#..##|...##',
  '=': '.....|.....|#####|.....|#####|.....|.....', '<': '...#.|..#..|.#...|#....|.#...|..#..|...#.',
  '>': '.#...|..#..|...#.|....#|...#.|..#..|.#...', '?': '.###.|#...#|....#|...#.|..#..|.....|..#..',
  '§': '.###.|#....|.##..|#..#.|.##..|...#.|###..', '×': '.....|#...#|.#.#.|..#..|.#.#.|#...#|.....',
  '°': '.##..|#..#.|.##..|.....|.....|.....|.....', '·': '.....|.....|.....|..#..|.....|.....|.....',
  '–': '.....|.....|.....|#####|.....|.....|.....', '≥': '.#...|..#..|...#.|..#..|.#...|.....|#####',
  '≤': '...#.|..#..|.#...|..#..|...#.|.....|#####', '\'': '..#..|..#..|.....|.....|.....|.....|.....',
};

const GLYPHS: Record<string, string[]> = Object.fromEntries(Object.entries(GLYPH_ROWS).map(([char, rows]) => [char, rows.split('|')]));

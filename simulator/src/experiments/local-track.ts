// A bounded excerpt of a local track as mono PCM at 48 kHz, for the entry points that render the
// program into microphones (`npm run maps -- --music`, `npm run experiment:countryside`). Owns process
// and file I/O: macOS's own decoder (decode-macos.swift) writes a temporary float file, which is read,
// deleted, and resampled with the `projx-dsp` resampler. Nothing is uploaded or kept.

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Dsp } from 'projx-dsp';
import type { Program } from '../results/countryside.ts';

const run = promisify(execFile);
const DECODER = fileURLToPath(new URL('./decode-macos.swift', import.meta.url));

/** `--name value` from the command line, or `fallback`. */
export function argument(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(name);
  const value = index > 0 ? process.argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : fallback;
}

/** `seconds` of `file` from `offsetS`, decoded and mono at the file's own sample rate. */
export async function localExcerpt(file: string, offsetS: number, seconds: number): Promise<{ pcm: Float32Array; rate: number }> {
  return decode(file, offsetS, seconds, []);
}

/** `seconds` of `file` from `offsetS`: its left and right channels at 48 kHz. */
export async function localStereo(dsp: Dsp, file: string, offsetS: number, seconds: number): Promise<{ left: Float32Array; right: Float32Array }> {
  const { pcm, rate } = await decode(file, offsetS, seconds, ['stereo']);
  const channel = (at: number) => {
    const own = Float32Array.from({ length: pcm.length / 2 }, (_, i) => pcm[2 * i + at]!);
    return rate === 48_000 ? own : dsp.warp(own, rate / 48_000);
  };
  return { left: channel(0), right: channel(1) };
}

async function decode(file: string, offsetS: number, seconds: number, options: string[]): Promise<{ pcm: Float32Array; rate: number }> {
  if (process.platform !== 'darwin') throw new Error('decoding a local track needs macOS (decode-macos.swift)');
  if (!(offsetS >= 0) || !(seconds > 0 && seconds <= 120)) throw new RangeError('offset must be ≥ 0 and the excerpt 0–120 s');
  const directory = await mkdtemp(join(tmpdir(), 'projx-track-'));
  try {
    const out = join(directory, 'excerpt.f32');
    const { stdout } = await run('swift', ['-module-cache-path', join(directory, 'cache'), DECODER, resolve(file), out, String(offsetS), String(seconds), ...options], { maxBuffer: 1 << 20 });
    const rate = Number(stdout.split(' ')[0]);
    if (!(rate >= 24_000 && rate <= 50_400)) throw new RangeError(`unsupported sample rate ${rate}`);
    const data = await readFile(out);
    const pcm = new Float32Array(data.length / 4);
    for (let i = 0; i < pcm.length; i++) pcm[i] = data.readFloatLE(i * 4);
    return { pcm, rate };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** `seconds` of `file` from `offsetS`, decoded, mono, resampled to 48 kHz. */
export async function localProgram(dsp: Dsp, file: string, offsetS: number, seconds: number): Promise<Program> {
  const { pcm: decoded, rate } = await localExcerpt(file, offsetS, seconds);
  const pcm = rate === 48_000 ? decoded : dsp.warp(decoded, rate / 48_000);
  const name = basename(file).replace(/\.[^.]+$/, '');
  return { dsp, pcm, title: `${name} (${seconds} s from ${offsetS} s)` };
}

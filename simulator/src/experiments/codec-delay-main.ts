// Entry point of the codec-delay experiment (CODEC_EXPERIMENTS.md, "Codec delay"). Decodes bounded excerpts
// of a local track (macOS), round-trips them through the DJ app's Electron with its Opus settings, and prints
// Markdown. Temporary files live in a fresh directory that is deleted; nothing is uploaded.
//
//   npm run experiment:codec-delay -w projx-simulator -- --music <file> [--offsets 600,1200,2400]
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Dsp } from 'projx-dsp';
import { codecDelayNanos, measureLag, opusHeadPreSkip } from './codec-delay.ts';
import { argument, localExcerpt, localProgram } from './local-track.ts';

const music = argument('--music', process.env.SIM_MUSIC);
if (!music) throw new Error('usage: npm run experiment:codec-delay -w projx-simulator -- --music <file> [--offsets 600,1200,2400]');
const offsets = argument('--offsets', '600,1200,2400')!.split(',').map(Number);
const SECONDS = 8;
const LATE_FRAME = 300;
const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
const directory = await mkdtemp(join(tmpdir(), 'projx-codec-delay-'));
const electron = createRequire(import.meta.url)('electron') as unknown as string;

interface Variant { frames: number; timestampUs: number; sampleRate: number; totalFrames: number }
interface DelayJob { kind: 'delay'; sampleRate: number; kbps: number; packets: number; durationsUs: number[]; opusHead: string | null; actualKbps: number; variants: Record<string, Variant> }

const read = async (path: string) => {
  const raw = await readFile(path);
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
};

try {
  console.log('| Excerpt | Input rate | kbit/s | Announced pre-skip | Codec delay | Decoded lag, whole / late joiner | Late joiner, configured / bare | First output, whole / late (frames) | Correlation |');
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  let title = '';
  for (const offset of offsets) {
    // The reference is the track at 48 kHz; the 44.1 kHz encoder gets the file's own samples when it has them.
    const program = await localProgram(dsp, music, offset, SECONDS);
    const source = await localExcerpt(music, offset, SECONDS);
    title = program.title.replace(/ \(.*$/, '');
    const reference = program.pcm;
    const jobs = [];
    for (const sampleRate of source.rate === 48_000 ? [48_000] : [48_000, source.rate]) {
      const input = join(directory, `in-${offset}-${sampleRate}.f32`);
      const pcm = sampleRate === 48_000 ? reference : source.pcm;
      await writeFile(input, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
      for (const kbps of [64, 24]) jobs.push({ kind: 'delay', input, output: join(directory, `out-${offset}-${sampleRate}-${kbps}`), sampleRate, kbps, lateFrame: LATE_FRAME });
    }
    await writeFile(join(directory, 'jobs.json'), JSON.stringify(jobs));
    const printed = execFileSync(electron, [new URL('./opus/main.cjs', import.meta.url).pathname, join(directory, 'jobs.json')], { encoding: 'utf8' });
    const results = printed.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line) as DelayJob);
    for (const [index, result] of results.entries()) {
      const output = jobs[index]!.output;
      const preSkip = result.opusHead ? opusHeadPreSkip(result.opusHead) : null;
      const whole = measureLag(reference, await read(`${output}-whole.f32`), 0);
      const wholeBare = measureLag(reference, await read(`${output}-wholeBare.f32`), 0);
      const late = measureLag(reference, await read(`${output}-late.f32`), LATE_FRAME * 480, { from: 24_000, length: 96_000 });
      const lateBare = measureLag(reference, await read(`${output}-lateBare.f32`), LATE_FRAME * 480, { from: 24_000, length: 96_000 });
      const delay = preSkip === null ? '—' : `${(Number(codecDelayNanos(preSkip)) / 1e6).toFixed(4)} ms`;
      const v = result.variants;
      console.log(`| ${offset} s | ${result.sampleRate} Hz | ${result.kbps} (${result.actualKbps.toFixed(1)}) | ${preSkip ?? '—'} | ${delay} | ${whole.lagSamples.toFixed(2)} (bare ${wholeBare.lagSamples.toFixed(2)}) / ${late.lagSamples.toFixed(2)} | ${late.lagSamples.toFixed(2)} / ${lateBare.lagSamples.toFixed(2)} | ${v.whole!.frames}, bare ${v.wholeBare!.frames} / ${v.late!.frames}, bare ${v.lateBare!.frames} | ${whole.correlation.toFixed(3)} / ${late.correlation.toFixed(3)} |`);
    }
  }
  console.log(`\n${title}, ${SECONDS} s per excerpt, mono at 48 kHz. Late joiners start decoding at packet ${LATE_FRAME} (3 s). Lags are in 48 kHz samples.`);
} finally {
  await rm(directory, { recursive: true, force: true });
}

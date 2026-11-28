// The codec experiment (CODEC_EXPERIMENTS.md): SinWhisky as upsampler, predictor, and timing refiner,
// and the SWC codec against Opus. Files and processes belong to this entry point; nothing is uploaded.
//
//   npm run experiment:codec -w projx-simulator -- --out <dir> [--pcm <mono f32> --sample-rate <hz> --title <text>] [--seconds 10] [--opus]
//
// Always runs the synthetic dance loop; --pcm adds a local excerpt (decode one with decode-macos.swift).
// --opus round-trips both through WebCodecs' Opus in the DJ app's Electron (headless), for reference.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Dsp, SWC_PREDICTORS } from 'projx-dsp';
import { align, bandLimited, compareTiming, comparePredictors, compareUpsamplers, danceLoop, FS, logSpectralDistance, runCodec, snrDb, type CodecRun } from './codec-bench.ts';
import { waveFile } from './metrics.ts';

function argument(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i < 0) return fallback;
  const value = process.argv[i + 1];
  if (!value || value.startsWith('--')) throw new Error(`missing value for ${name}`);
  return value;
}
const directory = resolve(argument('--out') ?? (() => { throw new Error('missing --out <dir>'); })());
await mkdir(directory, { recursive: true });
const seconds = Number(argument('--seconds', '10'));
if (!(seconds >= 4 && seconds <= 60)) throw new RangeError('--seconds must be within 4..60');
const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));

const signals: Array<{ name: string; title: string; samples: Float32Array }> = [
  { name: 'dance', title: `Synthetic 124 BPM dance loop (${seconds} s)`, samples: danceLoop(seconds) },
];
const pcmPath = argument('--pcm');
if (pcmPath) {
  const data = await readFile(resolve(pcmPath));
  if (data.length % 4) throw new RangeError('PCM must be little-endian float32 mono samples');
  const decoded = new Float32Array(data.length / 4);
  for (let i = 0; i < decoded.length; i++) decoded[i] = data.readFloatLE(i * 4);
  const rate = Number(argument('--sample-rate', '48000'));
  if (!(rate >= 24_000 && rate <= 50_400)) throw new RangeError('--sample-rate must be within 24000..50400 Hz for the Wasm resampler');
  const pcm = rate === FS ? decoded : dsp.warp(decoded, rate / FS);
  signals.push({ name: 'excerpt', title: argument('--title', 'local PCM excerpt')!, samples: pcm.subarray(0, Math.min(pcm.length, seconds * FS)) });
}

const settings = [1, 2, 3, 4].flatMap((rate) => [
  { rate, frame: 480, snrDb: 30, shaping: 0 },
  { rate, frame: 480, snrDb: 12, shaping: 0.9 },
  { rate, frame: 480, snrDb: 18, shaping: 0.9 },
]);
const opusRates = [32, 48, 64, 96, 128];
const lines: string[] = [];
const say = (line = '') => {
  lines.push(line);
  console.log(line);
};
const results: Record<string, unknown> = {};

for (const signal of signals) {
  say(`## ${signal.title}`);
  say();
  await writeFile(`${directory}/${signal.name}-original.wav`, waveFile(signal.samples));

  say('Upsampling the decimated stream (SNR against the band-limited signal, the most any upsampler can recover):');
  say();
  say('| Core rate | linear | cubic | SinWhisky | windowed sinc |');
  say('| --- | ---: | ---: | ---: | ---: |');
  const upsampling = compareUpsamplers(dsp, signal.samples.subarray(0, Math.min(signal.samples.length, 8 * FS)));
  for (const rate of [2, 3, 4, 6]) {
    const row = upsampling.filter((entry) => entry.rate === rate);
    say(`| ${48 / rate} kHz | ${row.map((entry) => `${entry.snrDb.toFixed(1)} dB (${entry.nsPerSample.toFixed(0)} ns)`).join(' | ')} |`);
  }
  say();

  say('Prediction gain (dB) and how often SinWhisky\'s circle is the best predictor of a 10 ms block:');
  say();
  const predictors = comparePredictors(dsp, signal.samples.subarray(0, Math.min(signal.samples.length, 8 * FS)));
  const names = Object.keys(predictors[0]!.gains);
  say(`| Core rate | ${names.join(' | ')} | circle best |`);
  say(`| --- | ${names.map(() => '---:').join(' | ')} | ---: |`);
  for (const row of predictors) say(`| ${48 / row.rate} kHz | ${names.map((name) => row.gains[name]!.toFixed(1)).join(' | ')} | ${(100 * row.circleBestShare).toFixed(0)} % |`);
  say();

  say('Timing the program in a microphone at a low rate (40 fractional delays, noise 10 dB under the program), RMS error (max) in µs:');
  say();
  const timing = compareTiming(dsp, signal.samples);
  const methods = [...new Set(timing.map((row) => row.method))];
  say(`| Correlated at | ${methods.join(' | ')} |`);
  say(`| --- | ${methods.map(() => '---:').join(' | ')} |`);
  for (const rate of [...new Set(timing.map((row) => row.rate))]) {
    say(`| ${48 / rate} kHz | ${methods.map((method) => { const row = timing.find((entry) => entry.rate === rate && entry.method === method)!; return `${row.rmsUs.toFixed(1)} (${row.maxUs.toFixed(0)})`; }).join(' | ')} |`);
  }
  say();

  say('SWC (10 ms frames), and Opus for reference:');
  say();
  say('| Codec | kbit/s | Core SNR | LSD all / ≥ 8 kHz | Encode | Decode | Delay | Predictors (previous/order 2/order 3/circle) |');
  say('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  const runs: Array<Omit<CodecRun, 'output'>> = [];
  for (const setting of settings) {
    const run = runCodec(dsp, signal.samples, setting);
    const { output, ...summary } = run;
    runs.push(summary);
    const label = `SWC ${48 / run.rate} kHz, ${run.shaping ? `shaped, ${run.snrDb} dB` : `white, ${run.snrDb} dB`}`;
    say(`| ${label} | ${run.kbps.toFixed(1)} | ${run.coreSnrDb.toFixed(1)} dB | ${run.lsd.all.toFixed(2)} / ${run.lsd.high.toFixed(2)} dB | ${run.encodeNs.toFixed(0)} ns | ${run.decodeNs.toFixed(0)} ns | ${run.delayMs.toFixed(1)} ms | ${run.predictors.join('/')} |`);
    if (run.snrDb === 18) await writeFile(`${directory}/${signal.name}-swc-${48 / run.rate}k.wav`, waveFile(output));
  }
  const opus: Array<Record<string, number>> = [];
  if (process.argv.includes('--opus')) {
    const input = `${directory}/${signal.name}.f32`;
    await writeFile(input, Buffer.from(signal.samples.buffer, signal.samples.byteOffset, signal.samples.byteLength));
    const jobs = opusRates.map((kbps) => ({ input, output: `${directory}/${signal.name}-opus-${kbps}.f32`, kbps, frameMs: 10 }));
    await writeFile(`${directory}/opus-jobs.json`, JSON.stringify(jobs));
    const electron = createRequire(import.meta.url)('electron') as unknown as string;
    const printed = execFileSync(electron, [new URL('./opus/main.cjs', import.meta.url).pathname, `${directory}/opus-jobs.json`], { encoding: 'utf8' });
    for (const line of printed.split('\n').filter((text) => text.startsWith('{'))) {
      const job = JSON.parse(line) as { kbps: number; actualKbps: number; encodeNs: number; decodeNs: number };
      const raw = await readFile(`${directory}/${signal.name}-opus-${job.kbps}.f32`);
      const decoded = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
      const { output, lag } = align(signal.samples, decoded);
      const lsd = logSpectralDistance(signal.samples, output);
      const coreSnr = snrDb(bandLimited(signal.samples, 3), bandLimited(output, 3));
      opus.push({ ...job, lsdAll: lsd.all, lsdHigh: lsd.high, delaySamples: lag });
      say(`| Opus ${job.kbps} | ${job.actualKbps.toFixed(1)} | ${coreSnr.toFixed(1)} dB (under 7.2 kHz) | ${lsd.all.toFixed(2)} / ${lsd.high.toFixed(2)} dB | ${job.encodeNs.toFixed(0)} ns | ${job.decodeNs.toFixed(0)} ns | ${((480 + lag) / FS * 1000).toFixed(1)} ms | — |`);
      if (job.kbps === 48) await writeFile(`${directory}/${signal.name}-opus-48.wav`, waveFile(output));
    }
  }
  say();
  results[signal.name] = { title: signal.title, upsampling, predictors, timing, codec: runs, opus, predictorNames: SWC_PREDICTORS };
}
await writeFile(`${directory}/results.json`, JSON.stringify(results, null, 2));
await writeFile(`${directory}/report.md`, `${lines.join('\n')}\n`);
console.log(`Wrote ${directory}/report.md, results.json, and WAV files to listen to.`);

// The equalizer and codec experiment (EQ_CODEC_EXPERIMENTS.md): R. Cecchini's sinwhisky.rs FAFT, its
// component equalizer and its SWL2 codec as ported to projx-dsp, measured for quality, cost and speed
// against conventional equalizers (Linkwitz–Riley, spectral masking, RBJ peaking), codecs (FLAC, Opus,
// SWC) and sinwhisky.rs itself, natively. Files and processes belong to this entry point.
//
//   npm run experiment:eq-codec -w projx-simulator -- --out <dir> [--track <music file>] [--rust <swl2-reference>] [--ffmpeg <path>] [--sections 1,2,3,4]
//
// --track decodes the excerpts sinwhisky.rs's SWL2 benchmark used (5 s stereo PCM16 at 60, 180 and 300 s,
// and 10 s mono at 60 s for the equalizer) with FFmpeg; without it only the synthetic tests run. --rust
// names the reference binary built from src/experiments/swl2-reference (native timings, cross-decoding).
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Dsp } from 'projx-dsp';
import { db, edgeLeakage, gainAccuracy, linkwitzRiley, logSpectralDistance, relativeError, rms, snr, spectralMask, transient } from './eq-codec-bench.ts';

function argument(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i < 0) return fallback;
  const value = process.argv[i + 1];
  if (!value || value.startsWith('--')) throw new Error(`missing value for ${name}`);
  return value;
}
const directory = resolve(argument('--out') ?? (() => { throw new Error('missing --out <dir>'); })());
await mkdir(directory, { recursive: true });
const track = argument('--track');
const rust = argument('--rust');
const ffmpeg = argument('--ffmpeg', 'ffmpeg')!;
const sections = new Set((argument('--sections', '1,2,3,4')!).split(',').map(Number));
const scratch = join(tmpdir(), `projx-eq-codec-${process.pid}`);
await mkdir(scratch, { recursive: true });
const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));

const lines: string[] = [];
const say = (line = '') => {
  lines.push(line);
  console.log(line);
};
const results: Record<string, unknown> = {};
const RATE = 44_100;
const hz = (f: number) => (TAU * f) / RATE;
const TAU = 2 * Math.PI;
const fixed = (v: number, digits = 1) => (Number.isFinite(v) ? v.toFixed(digits) : v > 0 ? '∞' : '−∞');
const time = (f: () => void, reps = 1) => {
  f();
  const start = performance.now();
  for (let i = 0; i < reps; i++) f();
  return (performance.now() - start) / reps;
};
/** One timed run (for work too long to repeat). */
const once = (f: () => void) => {
  const start = performance.now();
  f();
  return performance.now() - start;
};
const run = (command: string, args: string[]) => execFileSync(command, args, { encoding: 'utf8', maxBuffer: 1 << 26 });
const decode = async (start: number, seconds: number, channels: number, format: 's16le' | 'f32le', rate = RATE) => {
  const path = join(scratch, `excerpt-${start}-${seconds}-${channels}-${format}-${rate}.raw`);
  run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-ss', String(start), '-t', String(seconds), '-i', track!, '-f', format, '-ac', String(channels), '-ar', String(rate), path]);
  return { path, data: await readFile(path) };
};

// ---- 1. FAFT ------------------------------------------------------------------------------------

if (sections.has(1)) {
say('## 1. FAFT: the endpoint kernel, the joint tone fit and its fast path');
say();
  // A music window when a track is given, else a program-like synthetic one (tones and noise).
  let windows: Float32Array[];
  if (track) {
    const { data } = await decode(60, 30, 1, 'f32le');
    const pcm = new Float32Array(data.buffer, data.byteOffset, data.length / 4);
    windows = [0, 7, 13, 21, 29].map((s) => pcm.slice(s * RATE, s * RATE + 2049));
  } else {
    windows = [0, 1, 2, 3, 4].map((seed) => Float32Array.from({ length: 2049 }, (_, t) => 0.3 * Math.sin(0.031 * t + seed) + 0.2 * Math.sin(0.4 * t) + 0.05 * Math.sin(1.7 * t) + 0.01 * Math.sin(t * t * 1e-3)));
  }
  const omegas = Array.from({ length: 256 }, (_, k) => 0.0007 + k * 0.0119);
  const lists = { values: [] as number[][], derivatives: [] as number[][], fit: [] as number[][] };
  let worst = 0;
  for (const w of windows) {
    dsp.prepareFaft(w);
    lists.values.push([
      time(() => dsp.faftValues(omegas, { hann: true }), 5),
      time(() => dsp.faftValues(omegas, { hann: true, simd: true }), 5),
      time(() => dsp.faftValues(omegas.slice(0, 256), { hann: true, fast: true }), 5),
    ]);
    const exact = Float64Array.from(dsp.faftValues(omegas, { hann: true }));
    const fast = Float64Array.from(dsp.faftValues(omegas, { hann: true, fast: true }));
    const largest = Math.max(...exact.map(Math.abs));
    exact.forEach((v, i) => (worst = Math.max(worst, Math.abs(v - fast[i]!) / largest)));
    lists.derivatives.push([time(() => dsp.faftDerivatives(omegas.slice(0, 64), { simd: false }), 3), time(() => dsp.faftDerivatives(omegas.slice(0, 64)), 3)]);
    lists.fit.push([
      time(() => dsp.faftFit(omegas.slice(0, 48).map((o) => o * 0.25), { refine: 3 }), 1),
      time(() => dsp.faftFit(omegas.slice(0, 48).map((o) => o * 0.25), { refine: 3, fast: true }), 1),
    ]);
  }
  const mean = (rows: number[][], k: number) => rows.reduce((s, r) => s + r[k]!, 0) / rows.length;
  const per = (ms: number, count: number) => (ms * 1e6) / (count * 2048);
  say(`On ${track ? 'five 2048-sample windows of the track (60–90 s, mono)' : 'five synthetic 2048-sample windows'}, Node 24 (V8), one thread. A Hann value is three rectangular ones.`);
  say();
  say('| Hann values at 256 frequencies | time | ns per interval and frequency |');
  say('| --- | ---: | ---: |');
  for (const [k, name] of ['scalar f64', 'SIMD, two f64 lanes', 'fast, four f32 lanes'].entries()) say(`| ${name} | ${fixed(mean(lists.values, k), 2)} ms | ${fixed(per(mean(lists.values, k), 3 * 256), 2)} |`);
  say();
  say(`The fast path's largest error against f64: ${worst.toExponential(1)} of the largest value.`);
  say();
  say(`Exact derivatives (F, F′, F″) at 64 frequencies: ${fixed(mean(lists.derivatives, 0), 1)} ms scalar, ${fixed(mean(lists.derivatives, 1), 1)} ms in two lanes. A joint fit of 48 tones with 3 refinement rounds: ${fixed(mean(lists.fit, 0), 1)} ms exact (SIMD), ${fixed(mean(lists.fit, 1), 1)} ms fast (f32 lanes, derivatives from differences of values).`);
  say();
  results.faft = { values: lists.values, derivatives: lists.derivatives, fit: lists.fit, fastWorst: worst };
}

// ---- 2. The equalizer, synthetic ---------------------------------------------------------------

if (sections.has(2)) {
say('## 2. The component equalizer on synthetic signals');
say();
  const offsets = [-8, -2, -1, -0.5, -0.25, 0.25, 0.5, 1, 2, 8];
  const leakage = edgeLeakage(dsp, hz(1000), offsets);
  say('A tone `d` resolutions (2π/2048, 21.5 Hz) from a 1 kHz edge, in noise 74 dB down: the level that reaches the other band, relative to its own band (dB; lower is better).');
  say();
  say(`| Method | ${offsets.map((d) => `d = ${d}`).join(' | ')} |`);
  say(`| --- | ${offsets.map(() => '---:').join(' | ')} |`);
  for (const row of leakage) say(`| ${row.method} | ${row.leakDb.map((v) => fixed(v)).join(' | ')} |`);
  say();
  const gains = gainAccuracy(dsp, [hz(250), hz(2000)], [6, 0, -12]);
  say('Gain accuracy: 3 bands at +6, 0 and −12 dB (edges 250 Hz and 2 kHz), tones at random frequencies (a third within two resolutions of an edge) in noise 50 dB down; each tone\'s output against its band\'s gain (|error|, dB).');
  say();
  say('| Method | worst | mean | worst near an edge |');
  say('| --- | ---: | ---: | ---: |');
  for (const row of gains) say(`| ${row.method} | ${fixed(row.worstDb, 2)} | ${fixed(row.meanDb, 3)} | ${fixed(row.nearEdgeDb, 2)} |`);
  say();
  const click = transient(dsp, [hz(250), hz(2000)]);
  say('Transients: a click in silence with the middle band removed (gains 1, 0, 1); energy more than 64 samples before the click (pre-echo) and after it (ringing), relative to all of the output (dB).');
  say();
  say('| Method | pre-echo | ringing |');
  say('| --- | ---: | ---: |');
  for (const row of click) say(`| ${row.method} | ${fixed(row.preEchoDb)} | ${fixed(row.ringDb)} |`);
  say();
  results.equalizerSynthetic = { leakage, gains, click };
}

// ---- 3. The equalizer on music ------------------------------------------------------------------

if (track && sections.has(3)) {
  say('## 3. The component equalizer on music: cost and division');
  say();
  const { data } = await decode(60, 10, 1, 'f32le');
  const x = Float32Array.from(new Float32Array(data.buffer, data.byteOffset, data.length / 4));
  const edges = [hz(250), hz(2000)];
  const seconds = x.length / RATE;
  const rows: Array<{ method: string; ms: number; rtf: number; complete: number; latency: number; blockMax?: number }> = [];
  const variants: Array<[string, Parameters<Dsp['equalize']>[1]]> = [
    ['component, zero-phase, 1 refinement round (default)', { edges }],
    ['component, zero-phase, no refinement', { edges, refine: 0 }],
    ['component, zero-phase, 3 rounds (sinwhisky.rs default)', { edges, refine: 3 }],
    ['component, causal residual filters', { edges, lookahead: 0 }],
    ['component, 1024-sample windows', { edges, window: 1024 }],
    ['Butterworth zero-phase alone (no tones)', { edges, maxTones: 0 }],
  ];
  let reference: Float32Array[] = [];
  for (const [method, options] of variants) {
    const start = performance.now();
    const out = dsp.equalize(x, options!);
    const ms = performance.now() - start;
    if (reference.length === 0) reference = out.bands;
    const sum = new Float64Array(x.length);
    out.bands.forEach((b) => b.forEach((v, i) => (sum[i]! += v)));
    rows.push({ method, ms, rtf: ms / 1000 / seconds, complete: relativeError(x, sum), latency: out.latency });
  }
  const stats = dsp.configureEqualizer({ edges });
  // As an AudioWorklet would call it: stereo, 128-sample blocks; the longest block is a hop's whole work.
  const left = x, right = Float32Array.from(x, (v, i) => x[(i + 4410) % x.length]!);
  let longest = 0;
  let total = 0;
  dsp.configureEqualizer({ edges, channels: 2 });
  for (let at = 0; at + 128 <= x.length; at += 128) {
    const t0 = performance.now();
    for (const [channel, signal] of [[0, left], [1, right]] as const) {
      stats.input.set(signal.subarray(at, at + 128));
      dsp.processEqualizer(channel, 128);
    }
    const ms = performance.now() - t0;
    total += ms;
    longest = Math.max(longest, ms);
  }
  const tones = dsp.equalizerStats(0);
  rows.push({ method: 'component, stereo in 128-sample blocks', ms: total, rtf: total / 1000 / seconds, complete: 0, latency: stats.latency, blockMax: longest });
  const lr = linkwitzRiley(x, edges);
  rows.push({ method: 'Linkwitz–Riley 4 (JavaScript biquads)', ms: lr.milliseconds, rtf: lr.milliseconds / 1000 / seconds, complete: relativeError(x, lr.bands.reduce((s, b) => s.map((v, i) => v + b[i]!), new Float64Array(x.length))), latency: 0 });
  const mask = spectralMask(x, edges);
  rows.push({ method: 'spectral mask, Hann 2048 (JavaScript FFT)', ms: mask.milliseconds, rtf: mask.milliseconds / 1000 / seconds, complete: relativeError(x, mask.bands.reduce((s, b) => s.map((v, i) => v + b[i]!), new Float64Array(x.length))), latency: 2048 });
  let rustRow: Record<string, number> | undefined;
  if (rust) {
    // sinwhisky.rs works in PCM16 units (its circle tolerance is 4 of them).
    const pcm = join(scratch, 'eq-pcm16.f32');
    await writeFile(pcm, Buffer.from(Float32Array.from(x, (v) => v * 32768).buffer));
    const out = join(scratch, 'eq-rust-bands.f32');
    rustRow = JSON.parse(run(rust, ['divide', pcm, out, '2048', String(hz(6000)), '64', '1', '4', ...edges.map(String)]));
    const bands = new Float32Array((await readFile(out)).buffer);
    const rustBands = [0, 1, 2].map((b) => bands.subarray(b * x.length, (b + 1) * x.length).map((v) => v / 32768));
    const ms = 1000 * (rustRow!.analysis_s! + rustRow!.divide_s!);
    rows.push({ method: 'sinwhisky.rs bands.rs, native, offline (64 tones, 1 round)', ms, rtf: ms / 1000 / seconds, complete: relativeError(x, rustBands.reduce((s, b) => s.map((v, i) => v + b[i]!), new Float64Array(x.length))), latency: x.length });
    results.rustBands = rustBands.map((b, k) => ({ rmsDb: db(rms(b, 4096, x.length - 4096)), againstWasmSnrDb: snr(b.subarray(4096, x.length - 4096), reference[k]!.subarray(4096, x.length - 4096)) }));
  }
  say(`Ten seconds of the track (60–70 s, mono, 44.1 kHz), edges at 250 Hz and 2 kHz, tones fitted up to 6 kHz (at most 64 per 2048-sample window). Time on one thread; "complete" is the largest |Σ bands − input| relative to the input's peak.`);
  say();
  say('| Method | time | × real time | complete | latency |');
  say('| --- | ---: | ---: | ---: | ---: |');
  for (const row of rows) say(`| ${row.method} | ${fixed(row.ms, 0)} ms | ${fixed(row.rtf, 3)} | ${row.complete === 0 && row.blockMax !== undefined ? '—' : row.complete.toExponential(1)} | ${row.latency === x.length ? 'whole signal' : `${row.latency} samples (${fixed((1000 * row.latency) / RATE, 1)} ms)`} |`);
  say();
  const blockRow = rows.find((r) => r.blockMax !== undefined)!;
  say(`In 128-sample blocks (stereo) the mean block took ${fixed((blockRow.ms / (x.length / 128)), 3)} ms and the longest ${fixed(blockRow.blockMax!, 2)} ms, against 2.9 ms of audio per block: a hop's analysis lands in one block. ${tones.tones} tones in ${tones.windows} windows of the left channel (${fixed(tones.tones / tones.windows, 1)} per window).`);
  say();
  const bandsDb = reference.map((b) => db(rms(b, 4096, x.length - 4096) / rms(x, 4096, x.length - 4096)));
  say(`Band levels relative to the track: ${bandsDb.map((v) => `${fixed(v)} dB`).join(', ')} (low, mid, high).${rust ? ` sinwhisky.rs's bands (its hierarchical curve, three refinement rounds on its own seeds) against these: ${(results.rustBands as Array<{ againstWasmSnrDb: number }>).map((b) => `${fixed(b.againstWasmSnrDb)} dB`).join(', ')} of SNR.` : ''}`);
  say();
  // Listening files: the track equalized (+6, 0, −12 dB) by the component equalizer and by Linkwitz–Riley.
  const gains = [2, 1, 0.25];
  const component = dsp.equalize(x, { edges }, gains).output;
  const lrOut = Float32Array.from({ length: x.length }, (_, i) => lr.bands.reduce((s, b, k) => s + gains[k]! * b[i]!, 0));
  for (const [name, signal] of [['source', x], ['component-eq', component], ['linkwitz-riley-eq', lrOut]] as const) {
    const path = join(directory, `${name}.wav`);
    const raw = join(scratch, `${name}.f32`);
    await writeFile(raw, Buffer.from(Float32Array.from(signal).buffer));
    run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 'f32le', '-ar', String(RATE), '-ac', '1', '-i', raw, path]);
  }
  results.equalizerMusic = { rows, bandsDb, rust: rustRow };
}

// ---- 4. The codec -------------------------------------------------------------------------------

if (track && sections.has(4)) {
  say('## 4. SWL2 against FLAC, Opus and SWC');
  say();
  const table: Array<Record<string, string | number>> = [];
  for (const start of [60, 180, 300]) {
    const { path, data } = await decode(start, 5, 2, 's16le');
    const raw = new Int16Array(data.buffer, data.byteOffset, data.length / 2);
    const frames = raw.length / 2;
    const seconds = frames / RATE;
    const channels = [0, 1].map((c) => Int32Array.from({ length: frames }, (_, i) => raw[2 * i + c]!));
    const interleaved = (decoded: ArrayLike<number>[]) => Float64Array.from({ length: 2 * frames }, (_, i) => decoded[i % 2]![i >> 1]!);
    const source = interleaved(channels);
    const add = (codec: string, bytes: number, decoded: ArrayLike<number>[] | undefined, encodeMs: number, decodeMs: number, note = '') => {
      const row: Record<string, string | number> = { excerpt: `${start} s`, codec, bytes, kbps: (bytes * 8) / seconds / 1000, encodeRt: encodeMs / 1000 / seconds, decodeRt: decodeMs / 1000 / seconds, note };
      if (decoded) {
        const out = interleaved(decoded);
        let largest = 0;
        for (let i = 0; i < out.length; i++) largest = Math.max(largest, Math.abs(out[i]! - source[i]!));
        row.maxError = largest;
        row.snrDb = snr(source, out);
        row.lsdDb = logSpectralDistance(channels[0]!, decoded[0]!, RATE);
      }
      table.push(row);
      return row;
    };
    for (const tolerance of [0, 16, 128]) {
      for (const effort of ['full', 'fast'] as const) {
        let encoded!: ReturnType<Dsp['encodeSwl2']>;
        const encodeMs = once(() => (encoded = dsp.encodeSwl2(channels, { tolerance, effort })));
        let decoded!: Int32Array[];
        const decodeMs = once(() => (decoded = dsp.decodeSwl2(encoded.bytes)));
        add(`SWL2 τ=${tolerance}, ${effort} (Wasm)`, encoded.bytes.length, decoded, encodeMs, decodeMs);
        if (rust && effort === 'full') {
          const out = join(scratch, `rust-${start}-${tolerance}.swl2`);
          const report = JSON.parse(run(rust, ['encode', path, '2', out, String(tolerance)]));
          const same = Buffer.compare(await readFile(out), Buffer.from(encoded.bytes)) === 0;
          add(`SWL2 τ=${tolerance}, sinwhisky.rs (native)`, report.bytes, undefined, 1000 * report.encode_s, 1000 * report.decode_s, same ? 'the same bytes as the Wasm encoder' : 'bytes differ');
        }
      }
    }
    // Streaming: segments of 2^12 frames (93 ms), a key every 16 (1.5 s) or every segment.
    for (const keyInterval of [16, 1]) {
      let encoded!: ReturnType<Dsp['encodeSwl2']>;
      const encodeMs = once(() => (encoded = dsp.encodeSwl2(channels, { segmentExponent: 12, keyInterval, effort: 'fast', tolerance: 16 })));
      let decoded!: Int32Array[];
      const decodeMs = once(() => (decoded = dsp.decodeSwl2(encoded.bytes)));
      add(`SWL2 τ=16, fast, 93 ms segments, key every ${keyInterval}`, encoded.bytes.length, decoded, encodeMs, decodeMs);
    }
    // FLAC (FFmpeg's encoder, process start included).
    const flac = join(scratch, `${start}.flac`);
    const flacStart = performance.now();
    run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 's16le', '-ar', String(RATE), '-ac', '2', '-i', path, '-c:a', 'flac', flac]);
    const flacMs = performance.now() - flacStart;
    const flacDecodeStart = performance.now();
    run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', flac, '-f', 's16le', join(scratch, `${start}-flac.raw`)]);
    add('FLAC (FFmpeg, level 5)', (await readFile(flac)).length, channels, flacMs, performance.now() - flacDecodeStart, 'lossless; FFmpeg process included');
    // Opus (libopus), at the rates the transmission plan names, and higher.
    for (const kbps of [64, 128, 256]) {
      const opus = join(scratch, `${start}-${kbps}.opus`);
      const t0 = performance.now();
      run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 's16le', '-ar', String(RATE), '-ac', '2', '-i', path, '-c:a', 'libopus', '-b:a', `${kbps}k`, '-frame_duration', '10', opus]);
      const encodeMs = performance.now() - t0;
      const back = join(scratch, `${start}-${kbps}-opus.raw`);
      const t1 = performance.now();
      run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', opus, '-f', 's16le', '-ar', String(RATE), '-ac', '2', back]);
      const decodeMs = performance.now() - t1;
      const pcm = new Int16Array((await readFile(back)).buffer);
      // Opus's decoder output starts with its pre-skip removed; align on the best lag within 20 ms.
      let lag = 0, best = -Infinity;
      for (let l = 0; l < 900; l++) {
        let c = 0;
        for (let i = 0; i < 44_100; i += 7) c += raw[2 * i]! * (pcm[2 * (i + l)] ?? 0);
        if (c > best) { best = c; lag = l; }
      }
      const decoded = [0, 1].map((c) => Int32Array.from({ length: frames }, (_, i) => pcm[2 * (i + lag) + c] ?? 0));
      add(`Opus ${kbps} kbit/s, 10 ms frames (libopus)`, (await readFile(opus)).length, decoded, encodeMs, decodeMs, 'perceptual: SNR is not its measure');
    }
    // SWC, per channel at 48 kHz (its only rate), a near-transparent and a shaped setting.
    const swcSource = await decode(start, 5, 2, 'f32le', 48_000);
    const f32 = new Float32Array(swcSource.data.buffer, swcSource.data.byteOffset, swcSource.data.length / 4);
    for (const settings of [{ rate: 1, frame: 480, snrDb: 30, shaping: 0 }, { rate: 2, frame: 480, snrDb: 18, shaping: 0.9 }]) {
      let bytes = 0, encodeMs = 0, decodeMs = 0;
      const decoded: Float32Array[] = [];
      const mono: Float32Array[] = [];
      for (let c = 0; c < 2; c++) {
        const signal = Float32Array.from({ length: f32.length / 2 }, (_, i) => f32[2 * i + c]!);
        mono.push(signal);
        const input = dsp.configureSwcEncoder(settings);
        dsp.configureSwcDecoder(settings.rate, settings.frame);
        const out = new Float32Array(signal.length);
        for (let i = 0; i + settings.frame <= signal.length; i += settings.frame) {
          input.set(signal.subarray(i, i + settings.frame));
          let t = performance.now();
          const packet = dsp.encodeSwc().slice();
          encodeMs += performance.now() - t;
          bytes += packet.length;
          t = performance.now();
          out.set(dsp.decodeSwc(packet).output, i);
          decodeMs += performance.now() - t;
        }
        const delay = dsp.swcDelay(settings.rate);
        decoded.push(out.slice(delay));
      }
      const n = decoded[0]!.length - 4800;
      const row = add(`SWC ${48 / settings.rate} kHz core, ${settings.snrDb} dB${settings.shaping ? ', shaped' : ''} (48 kHz input)`, bytes, undefined, encodeMs, decodeMs, '10 ms frames, each decodable alone');
      row.snrDb = snr(mono[0]!.subarray(0, n), decoded[0]!.subarray(0, n));
      row.lsdDb = logSpectralDistance(mono[0]!.subarray(0, n), decoded[0]!.subarray(0, n), 48_000);
    }
  }
  say('Three 5-second stereo excerpts of the track (60, 180 and 300 s; PCM16, 44.1 kHz; 882,000 bytes each), the ones sinwhisky.rs\'s SWL2 benchmark used. Time as a share of the audio\'s duration on one thread (Wasm: Node 24). SNR over both channels; log-spectral distance (LSD) on the left channel.');
  say();
  say('| Excerpt | Codec | Bytes | kbit/s | Max error | SNR | LSD | Encode × RT | Decode × RT | Note |');
  say('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const row of table) say(`| ${row.excerpt} | ${row.codec} | ${row.bytes} | ${fixed(row.kbps as number, 0)} | ${row.maxError ?? '—'} | ${row.snrDb === undefined ? '—' : `${fixed(row.snrDb as number)} dB`} | ${row.lsdDb === undefined ? '—' : `${fixed(row.lsdDb as number, 2)} dB`} | ${fixed(row.encodeRt as number, 3)} | ${fixed(row.decodeRt as number, 3)} | ${row.note} |`);
  say();
  results.codec = table;
}

await writeFile(join(directory, 'report.md'), `${lines.join('\n')}\n`);
await writeFile(join(directory, 'results.json'), JSON.stringify(results, null, 1));
console.log(`\nWrote ${directory}`);

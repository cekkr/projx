// Entry point of the playback experiment (PLAYBACK_EXPERIMENTS.md): excerpts of a local stereo track go through the
// DJ app's Opus encoder, a seeded network and clocks, and the phones' own playback code. The Swift program runs the
// iOS app's decoder and worker sources on this Mac, against a simulated output and, with --live, its real audio
// hardware, muted. The Kotlin core replays the same decoded slots. Prints Markdown. Temporary files live in a fresh
// directory that is deleted; nothing is uploaded. macOS only.
//
//   npm run experiment:playback -w projx-simulator -- --music <file> [--offsets 1740,4260] [--live] [--kotlin]
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Dsp } from 'projx-dsp';
import { argument, localStereo } from './local-track.ts';
import {
  buildTrace, fitFrameTimes, LIVE_SCENARIOS, measurePlayback, quantile, SCENARIOS,
  type AdoptedPlan, type PlaybackScenario, type PlaybackTruth, type PlaybackWindow,
} from './playback.ts';

const music = argument('--music', process.env.SIM_MUSIC);
if (!music) throw new Error('usage: npm run experiment:playback -w projx-simulator -- --music <file> [--offsets 1740,4260] [--live] [--kotlin]');
const offsets = argument('--offsets', '1740,4260')!.split(',').map(Number);
const run = promisify(execFile);
const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
const directory = await mkdtemp(join(tmpdir(), 'projx-playback-'));

interface Trial {
  name: string;
  offset: number;
  scenario: PlaybackScenario;
  input: { left: Float32Array; right: Float32Array };
  truth: PlaybackTruth;
  file: string;
}

/** What the Swift program prints about a replay. */
interface Replayed {
  decoded: number;
  concealed: number;
  seams: number;
  cleared: number;
  plans: AdoptedPlan[];
  meanRenderMicros: number;
  worstRenderMicros: number;
  missingFrames: number;
  measuredFrames: number;
  minimumDelayMs: number;
}

interface Live {
  outputLatencyNanos: number;
  worstLoopErrorMicros: number;
  writers: number;
  minimumDelayMs: number;
}

try {
  const seconds = Math.max(...SCENARIOS.map((scenario) => scenario.seconds));
  const program = local('./playback-trial');
  const flags = ['-c', 'release', '-Xswiftc', '-enable-testing', '--package-path', program];
  const [tracks] = await Promise.all([
    Promise.all(offsets.map((offset) => localStereo(dsp, music, offset, seconds))),
    run('swift', ['build', ...flags], { maxBuffer: 1 << 24 }),
  ]);
  const { stdout: binaries } = await run('swift', ['build', ...flags, '--show-bin-path']);
  const player = join(binaries.trim(), 'playback-trial');

  const jobs = await Promise.all(tracks.map(async ({ left, right }, index) => {
    const pcm = new Float32Array(2 * left.length);
    pcm.set(left);
    pcm.set(right, left.length);
    const input = join(directory, `in-${index}.f32`);
    await writeFile(input, new Uint8Array(pcm.buffer));
    return { kind: 'packets', input, output: join(directory, `packets-${index}`), kbps: 96 };
  }));
  await writeFile(join(directory, 'jobs.json'), JSON.stringify(jobs));
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const { stdout: encoded } = await run(electron, [local('./opus/main.cjs'), join(directory, 'jobs.json')], { maxBuffer: 1 << 24 });
  const headers = encoded.split('\n').filter((line) => line.startsWith('{')).map((line) => (JSON.parse(line) as { opusHead: string }).opusHead);

  const trials: Trial[] = [], liveTrials: Trial[] = [];
  for (const [index, input] of tracks.entries()) {
    const packets = (await readFile(jobs[index]!.output, 'utf8')).split('\n');
    const onThisMac = process.argv.includes('--live') && index === 0 ? LIVE_SCENARIOS : [];
    for (const scenario of [...SCENARIOS, ...onThisMac]) {
      const isLive = onThisMac.includes(scenario);
      const { text, truth } = buildTrace(packets.slice(0, scenario.seconds * 100), headers[index]!, scenario);
      const file = join(directory, `${scenario.name}-${offsets[index]}${isLive ? '-live' : ''}`);
      await writeFile(`${file}.${isLive ? 'live' : 'trace'}`, text);
      (isLive ? liveTrials : trials).push({ name: `${scenario.name}, ${offsets[index]} s`, offset: offsets[index]!, scenario, input, truth, file });
    }
  }

  // Real time, so they play while the rest is measured.
  const live = Promise.all(liveTrials.map(async (trial) => {
    const out = `${trial.file}-out`;
    const { stdout } = await run(player, ['live', `${trial.file}.live`, out], { maxBuffer: 1 << 24 });
    return { trial, out, result: JSON.parse(stdout) as Live };
  }));

  console.log('| Trial | Slots decoded / not decoded | Late, median / 95 % / worst (µs) | Correlation, median / lowest | Level, lowest / highest (dB) | Audible seams | Frames missing | Window minimum (ms) | Render a slot, mean / worst (µs) |');
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  const replays = await Promise.all(trials.map(async (trial) => {
    const { stdout } = await run(player, ['replay', `${trial.file}.trace`, trial.file], { maxBuffer: 1 << 24 });
    return JSON.parse(stdout) as Replayed;
  }));
  const kotlin = process.argv.includes('--kotlin') ? replayInKotlin(directory) : undefined;
  for (const [index, trial] of trials.entries()) {
    const replay = replays[index]!, { truth } = trial;
    const played = await samples16(`${trial.file}.s16`);
    const heardAt = (frame: number) => truth.offsetNanos + truth.outputStartNanos + frame * truth.outputFrameNanos + truth.acousticNanos;
    const windows = measurePlayback(dsp, trial.input, trial.scenario.plans, replay.plans, truth, played, heardAt);
    console.log(`| ${trial.name} | ${replay.decoded} / ${replay.concealed} | ${summary(windows)} | ${replay.seams} | ${((100 * replay.missingFrames) / replay.measuredFrames).toFixed(2)} % | ${replay.minimumDelayMs.toFixed(0)} | ${replay.meanRenderMicros.toFixed(0)} / ${replay.worstRenderMicros.toFixed(0)} |`);
  }

  if (process.argv.includes('--kotlin')) {
    await kotlin;
    let different = 0, total = 0;
    for (const trial of trials) {
      const [swift, other] = await Promise.all([samples16(`${trial.file}.s16`), samples16(`${trial.file}.kotlin.s16`)]);
      if (swift.length !== other.length) throw new Error(`${trial.name}: the cores played ${swift.length} and ${other.length} frames`);
      total += swift.length;
      different += swift.reduce((count, sample, i) => count + (sample === other[i] ? 0 : 1), 0);
    }
    console.log(`\nOf ${total} frames, the Kotlin core played ${different} differently.`);
  }

  if (liveTrials.length > 0) {
    console.log('\n| On this Mac\'s output | Late, median / 95 % / worst (µs) | Correlation, median / lowest | Level, lowest / highest (dB) | Seconds measured | Converter (ppm) | Writers | Reported latency / window minimum (ms) |');
    console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const { trial, out, result } of await live) {
      const raw = await readFile(`${out}.f32`);
      const played = Float32Array.from({ length: raw.length / 4 }, (_, i) => 32_768 * raw.readFloatLE(4 * i));
      const buffers = (await readFile(`${out}.tsv`, 'utf8')).split('\n').map((line) => {
        const [writer, nanos, count] = line.split('\t').map(Number);
        return { writer: writer!, nanos: nanos!, count: count! };
      });
      const windows: PlaybackWindow[] = [], drifts: string[] = [];
      let at = 0;
      for (let writer = 1; writer <= result.writers; writer++) {
        const own = buffers.filter((buffer) => buffer.writer === writer), count = own.reduce((sum, buffer) => sum + buffer.count, 0);
        const samples = played.subarray(at, at + count);
        at += count;
        // A writer that lasted less than a second has no steady clock to measure against.
        if (count < 48_000) continue;
        const line = fitFrameTimes(own);
        drifts.push(line.driftPpm.toFixed(1));
        const heardAt = (frame: number) => trial.truth.offsetNanos + line.nanosAt(frame) + result.outputLatencyNanos;
        // Past the writer's own start: the player fades in and settles.
        windows.push(...measurePlayback(dsp, trial.input, trial.scenario.plans, [], trial.truth, samples, heardAt));
      }
      console.log(`| ${trial.name} | ${summary(windows)} | ${(windows.length / 10).toFixed(0)} | ${drifts.join(', ')} | ${result.writers} | ${(result.outputLatencyNanos / 1e6).toFixed(1)} / ${result.minimumDelayMs.toFixed(0)} |`);
    }
  }
} finally {
  if (process.argv.includes('--keep')) console.error(directory);
  else await rm(directory, { recursive: true, force: true });
}

/** Runs the Android core's replay of every trace in `traces`. */
async function replayInKotlin(traces: string): Promise<void> {
  const java = process.env.JAVA_HOME ?? '/Applications/Android Studio.app/Contents/jbr/Contents/Home';
  if (!existsSync(java)) throw new Error('--kotlin needs JAVA_HOME');
  const android = local('../../../android');
  await run(join(android, 'gradlew'), ['--offline', '-p', android, ':core:test', '--tests', 'com.projx.core.PlaybackTrialTest', '--rerun'],
    { env: { ...process.env, JAVA_HOME: java, PROJX_PLAYBACK_TRIAL: traces }, maxBuffer: 1 << 24 });
}

function summary(windows: readonly PlaybackWindow[]): string {
  const late = windows.map(({ lateUs }) => lateUs), size = late.map(Math.abs), correlation = windows.map((window) => window.correlation);
  const level = windows.map(({ levelDb }) => levelDb);
  return `${quantile(late, 0.5).toFixed(0)} / ${quantile(size, 0.95).toFixed(0)} / ${Math.max(...size).toFixed(0)} | ${quantile(correlation, 0.5).toFixed(4)} / ${Math.min(...correlation).toFixed(3)} | ${Math.min(...level).toFixed(1)} / ${Math.max(...level).toFixed(1)}`;
}

async function samples16(path: string): Promise<Int16Array> {
  const raw = await readFile(path);
  return new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
}

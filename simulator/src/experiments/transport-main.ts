// Entry point of the transport experiment (TRANSPORT_EXPERIMENTS.md): an excerpt of a local stereo track goes through
// the DJ app's Opus encoder and, in real time, a real helper to phones behind seeded networks. The phones are the iOS
// app's own connection and playback sources, on this Mac's audio hardware, muted. Then parties of simulated speakers
// load the helper while its planner works. Prints Markdown. Temporary files live in a fresh directory that is
// deleted; everything stays on this machine. macOS only.
//
//   npm run experiment:transport -w projx-simulator -- --music <file> [--offset 1740]
//   npm run experiment:transport -w projx-simulator -- --music <file> --mixed      (network and Bluetooth together)
//   `--single` with either of them hides the helper's bundles from the phones, for comparison.
//   npm run experiment:transport -w projx-simulator -- --load
//   npm run experiment:transport -w projx-simulator -- --music <file> --serve 120   (a party for the debug apps, BRIDGE §6)
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Dsp } from 'projx-dsp';
import { createHelperServer, type HelperServer } from 'projx-node-helper/app';
import { DEFAULT_CONFIG } from 'projx-node-helper/config';
import { argument, localStereo } from './local-track.ts';
import { fitFrameTimes, measurePlayback, quantile, type PlaybackPlan, type PlaybackWindow } from './playback.ts';
import { loadHelper } from './transport-load.ts';
import { BluetoothLink, FaultyLink, MIXED, PA_LATENCY_NANOS, PHONES, ProgramHost, SLOT_NANOS } from './transport.ts';

/** The reference clock is another crystal than the phones'. */
const REFERENCE_PPM = 40, REFERENCE_ORIGIN = 7_000_000_000;
const SECONDS = 32, PLAY_SECONDS = 28;
const isMixed = process.argv.includes('--mixed'), singleFrames = process.argv.includes('--single');
/** The phones stand 137 m from the PA, so that its sound leaves their delivery time, and 172 m over the internet. */
const STAGE_MS = isMixed ? 500 : 400;
/** Traffic is counted between these, once every phone has settled. */
const COUNT_S = [8, 27] as const;

const music = argument('--music', process.env.SIM_MUSIC);
const withLoad = process.argv.includes('--load');
if (!music && !withLoad) throw new Error('usage: npm run experiment:transport -w projx-simulator -- --music <file> [--offset 1740], or --load');
const serveSeconds = Number(argument('--serve', '0'));
const run = promisify(execFile);
const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
const directory = await mkdtemp(join(tmpdir(), 'projx-transport-'));
const origin = process.hrtime.bigint();
/** The reference clock at a reading of this machine's. */
const reference = (machineNanos: number) => REFERENCE_ORIGIN + machineNanos * (1 + REFERENCE_PPM * 1e-6);
const machineNow = () => Number(process.hrtime.bigint() - origin);
const referenceNow = () => Math.round(reference(machineNow()));

interface Phone {
  uptimeNanos: string;
  continuousNanos: string;
  outputLatencyNanos: number;
  writers: number;
  worstLoopErrorMicros: number;
  playingShare: number;
  sync: string[];
  /** Every delay the phone played at. */
  delaysMs: number[];
  delivery: { latencyMs?: number; lossPercent?: number; bluetoothPercent?: number } | null;
}

try {
  if (music && serveSeconds) await serveParty(music, serveSeconds);
  else if (music) await playParty(music);
  if (withLoad) {
    console.log('\n| Speakers | Planner | Frames in a datagram | Solves | Lateness, median / 99 % / worst (ms) | Later than 20 ms | Datagrams a second | Mbit/s | Sending thread busy | Speakers served by datagram |');
    console.log('| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const speakers of [40, 130, 250]) {
      for (const [worker, bundled] of [[false, 1], [true, 1], [true, 8]] as const) {
        const load = await loadHelper(speakers, worker, 500, bundled);
        console.log(`| ${speakers} | ${worker ? 'worker thread' : 'same thread'} | ${bundled} | ${load.solves} | ${[0.5, 0.99, 1].map((q) => quantile(load.latenessMs, q).toFixed(1)).join(' / ')} | ${(100 * load.latenessMs.filter((ms) => ms > 20).length / load.latenessMs.length).toFixed(2)} % | ${load.datagramsPerSecond.toFixed(0)} | ${load.mbps.toFixed(1)} | ${(100 * load.busy).toFixed(0)} % | ${load.datagramPeers} |`);
      }
    }
  }
} finally {
  if (process.argv.includes('--keep')) console.error(directory);
  else await rm(directory, { recursive: true, force: true });
}

async function playParty(music: string): Promise<void> {
  const program = local('./playback-trial');
  const flags = ['-c', 'release', '-Xswiftc', '-enable-testing', '--package-path', program];
  const [input] = await Promise.all([
    localStereo(dsp, music, Number(argument('--offset', '1740')), SECONDS),
    run('swift', ['build', ...flags], { maxBuffer: 1 << 24 }),
  ]);
  const { stdout: binaries } = await run('swift', ['build', ...flags, '--show-bin-path']);
  const { packets, opusHead } = await encode(input);

  const helper = createHelperServer({ ...DEFAULT_CONFIG, port: 0, plannerWorker: new URL(import.meta.resolve('projx-node-helper/planner-worker')) }, referenceNow);
  const { port } = await helper.listen();
  const host = await ProgramHost.open(port);
  const groups = isMixed ? MIXED : PHONES.map((faults) => ({ phones: [faults], radio: undefined }));
  const links: FaultyLink[] = [], names: string[] = [], radios: { link: BluetoothLink; end: number }[] = [];
  for (const { phones, radio } of groups) {
    const opened = await Promise.all(phones.map((faults) => FaultyLink.open(port, { ...faults, singleFrames })));
    if (radio) {
      const link = await BluetoothLink.open(radio, [opened[0]!.delivered, opened[1]!.delivered]);
      for (const end of [0, 1]) radios[links.length + end] = { link, end };
    }
    links.push(...opened);
    names.push(...phones.map(({ name }) => name));
  }
  const traffic = COUNT_S.map((s) => new Promise<number[][]>((resolve) => {
    setTimeout(() => resolve(links.map((link, i) => {
      const radio = radios[i];
      const sent = radio?.link.ends[radio.end], got = radio?.link.ends[radio.end];
      return [link.programDatagrams, link.programBytes, sent?.bytes ?? 0, sent?.programBytes ?? 0, got?.first ?? 0];
    })), 1_000 * s);
  }));
  const firstCapture = host.stream(packets, opusHead, referenceNow);
  const phones = await Promise.all(links.map(async (link, index) => {
    const out = join(directory, `phone-${index}`);
    const { stdout } = await run(join(binaries.trim(), 'playback-trial'),
      ['party', `ws://127.0.0.1:${link.controlPort}/ws`, host.sessionCode, String(STAGE_MS), String(PLAY_SECONDS), out, String(radios[index]?.link.port(radios[index]!.end) ?? 0)], { maxBuffer: 1 << 24 });
    return { out, result: JSON.parse(stdout) as Phone };
  }));
  const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json() as { repairedFrames: number };
  host.close();
  for (const link of links) link.close();
  for (const radio of radios) if (radio?.end === 0) radio.link.close();
  const [before, after] = await Promise.all(traffic);
  await helper.close();

  const presentation = Float64Array.from({ length: packets.length + 1 }, (_, s) => firstCapture + s * SLOT_NANOS + PA_LATENCY_NANOS);
  console.log('| Phone | Frames lost by the link / never arrived | Clock error, median / 95 % / worst (µs) | Late, median / 95 % / worst (µs) | Correlation with the program, median / lowest | Seconds playing / fading or silent | 99.5 % of frames within (ms) | Screen |');
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const [index, { out, result }] of phones.entries()) {
    const link = links[index]!;
    // The phones' clock in this process's terms. Whether Node counts sleep depends on its version.
    const [awake, continuous] = [result.uptimeNanos, result.continuousNanos].map((nanos) => Number(BigInt(nanos) - origin));
    const between = (nanos: number) => nanos > 0 && nanos < machineNow();
    const shift = between(awake!) ? 0 : between(continuous!) ? continuous! - awake! : NaN;
    if (Number.isNaN(shift)) throw new Error('this process and the phones share no clock');
    const machine = (uptime: number) => uptime - Number(origin) + shift;

    const clockErrors = (await readFile(`${out}.clock.tsv`, 'utf8')).split('\n').map((line) => {
      const [at, offset] = line.split('\t').map(Number);
      return (offset! - (reference(machine(at!)) - at!)) / 1_000;
    });
    const windows = await measure(input, out, result, presentation, link.delivered, (uptime) => reference(machine(uptime)));
    // The last second could still be repaired when the phone left.
    const first = Math.min(...link.delivered), last = Math.max(...link.delivered) - 100;
    let missing = 0;
    for (let s = first; s <= last; s++) if (!link.delivered.has(s)) missing++;
    // The others are the fade-in at the start, and fades around frames that came too late.
    const heard = windows.filter((window) => Math.abs(window.levelDb) < 3);
    const { delivery } = result;
    if (new Set(result.delaysMs).size > 1) throw new Error(`the plan moved: ${result.delaysMs.join(', ')} ms`);
    console.log(`| ${names[index]!} | ${link.lost} / ${missing} | ${spread(clockErrors)} | ${spread(heard.map(({ lateUs }) => lateUs))} | ${quantile(heard.map(({ correlation }) => correlation), 0.5).toFixed(4)} / ${Math.min(...heard.map(({ correlation }) => correlation)).toFixed(3)} | ${(heard.length / 10).toFixed(1)} / ${((windows.length - heard.length) / 10).toFixed(1)} | ${delivery?.latencyMs?.toFixed(0) ?? '–'} | ${result.sync.join(' → ')} |`);
  }
  console.log(`\n| Phone | Helper: datagrams a second | Helper: kbit/s | Frames first by Bluetooth | Bluetooth sent: kbit/s, of it program |\n| --- | ---: | ---: | ---: | ---: |`);
  for (const [i, name] of names.entries()) {
    const [datagrams, bytes, radio, program, first] = after![i]!.map((count, j) => (count - before![i]![j]!) / (COUNT_S[1] - COUNT_S[0])) as [number, number, number, number, number];
    console.log(`| ${name} | ${datagrams.toFixed(1)} | ${(bytes * 0.008).toFixed(0)} | ${radios[i] ? `${first.toFixed(0)} %` : '–'} | ${radios[i] ? `${(radio * 0.008).toFixed(0)}, ${(program * 0.008).toFixed(0)}` : '–'} |`);
  }
  console.log(`\nThe helper repaired ${health.repairedFrames} frames.`);
}

/** Plays the track to whichever debug apps join, on this machine only. */
async function serveParty(music: string, seconds: number): Promise<void> {
  const { packets, opusHead } = await encode(await localStereo(dsp, music, Number(argument('--offset', '1740')), seconds));
  const helper = createHelperServer({ ...DEFAULT_CONFIG, plannerWorker: new URL(import.meta.resolve('projx-node-helper/planner-worker')) }, referenceNow);
  const { port } = await helper.listen();
  const host = await ProgramHost.open(port);
  console.log(`ws://127.0.0.1:${port}/ws (ws://10.0.2.2:${port}/ws from the Android emulator), party ${host.sessionCode}`);
  host.stream(packets, opusHead, referenceNow);
  await new Promise((resolve) => { setTimeout(resolve, 1_000 * seconds); });
  const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json() as { datagramPeers: number; repairedFrames: number };
  console.log(`${health.datagramPeers} speakers by datagram, ${health.repairedFrames} frames repaired, planner: ${JSON.stringify(helper.plannerStatus(host.sessionCode)?.speakers)}`);
  host.close();
  await helper.close();
}

async function encode({ left, right }: { left: Float32Array; right: Float32Array }): Promise<{ packets: Buffer[]; opusHead: string }> {
  const pcm = new Float32Array(2 * left.length);
  pcm.set(left);
  pcm.set(right, left.length);
  const input = join(directory, 'in.f32'), output = join(directory, 'packets'), jobs = join(directory, 'jobs.json');
  await writeFile(input, new Uint8Array(pcm.buffer));
  await writeFile(jobs, JSON.stringify([{ kind: 'packets', input, output, kbps: 96 }]));
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const { stdout } = await run(electron, [local('./opus/main.cjs'), jobs], { maxBuffer: 1 << 24 });
  const { opusHead } = JSON.parse(stdout.split('\n').find((line) => line.startsWith('{'))!) as { opusHead: string };
  return { packets: (await readFile(output, 'utf8')).split('\n').map((hex) => Buffer.from(hex, 'hex')), opusHead };
}

/** Compares every writer's output with the program, at the instants the reference clock gives. */
async function measure(
  input: { left: Float32Array; right: Float32Array }, out: string, phone: Phone, presentationNanos: Float64Array, delivered: ReadonlySet<number>,
  referenceAt: (uptime: number) => number,
): Promise<PlaybackWindow[]> {
  const raw = await readFile(`${out}.f32`);
  const played = Float32Array.from({ length: raw.length / 4 }, (_, i) => 32_768 * raw.readFloatLE(4 * i));
  const buffers = (await readFile(`${out}.tsv`, 'utf8')).split('\n').filter(Boolean).map((line) => {
    const [writer, nanos, count] = line.split('\t').map(Number);
    return { writer: writer!, nanos: nanos!, count: count! };
  });
  // Gaps of three or more slots fade on purpose (§10.2).
  const lost = (s: number) => !delivered.has(s);
  const faded = Uint8Array.from(presentationNanos, (_, s) => {
    for (let first = s - 4; first <= s + 2; first++) if (lost(first) && lost(first + 1) && lost(first + 2)) return 1;
    return 0;
  });
  const plan: PlaybackPlan = { atS: 0, delayMs: phone.delaysMs[0] ?? NaN, gainsDb: [0, 0, 0, 0, 0, 0], mix: [0.5, 0.5] };
  const windows: PlaybackWindow[] = [];
  let at = 0;
  for (let writer = 1; writer <= phone.writers; writer++) {
    const own = buffers.filter((buffer) => buffer.writer === writer), count = own.reduce((sum, buffer) => sum + buffer.count, 0);
    const samples = played.subarray(at, at + count);
    at += count;
    if (count < 96_000) continue;
    const line = fitFrameTimes(own);
    // Past the writer's own start, while the player waits for its clock and fades in.
    windows.push(...measurePlayback(dsp, input, [plan], [], { presentationNanos, faded }, samples, (frame) => referenceAt(line.nanosAt(frame)) + phone.outputLatencyNanos));
  }
  return windows;
}

function spread(values: readonly number[]): string {
  const size = values.map(Math.abs);
  return `${quantile(values, 0.5).toFixed(0)} / ${quantile(size, 0.95).toFixed(0)} / ${Math.max(...size).toFixed(0)}`;
}

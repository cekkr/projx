// Reproducible local PCM experiment. Files and sockets belong to this entry point; no track is uploaded.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Dsp } from 'projx-dsp';
import { announceWaveform, FAST_ANNOUNCE_BAND } from '../calibration/announce.ts';
import { EXPERIMENT_BAND, ProgramRenderer } from '../calibration/program.ts';
import { runCalibration, type CalibrationOptions, type CalibrationReport } from '../calibration/run.ts';
import { signalPaths, type MixRequest } from '../calibration/render.ts';
import { sourceOf } from '../world/propagation.ts';
import type { Playback } from '../world/field.ts';
import { hashSeed, mulberry32 } from '../world/random.ts';
import { gardenScene } from '../world/garden.ts';
import { hillScene, type Scene } from '../world/scene.ts';
import { startSimulator } from '../server/app.ts';
import { spectrumMetrics, waveFile, type SpectrumMetrics } from './metrics.ts';
function argument(name: string, fallback?: string): string {
  const i = process.argv.indexOf(name), value = i > 0 ? process.argv[i + 1] : fallback;
  if (!value || value.startsWith('--')) throw new Error(`missing ${name}`);
  return value;
}
const sceneName = argument('--scene', 'garden');
if (!['garden', 'hill'].includes(sceneName)) throw new RangeError('scene must be garden or hill (festival uses an oracle, not microphone detection)');
const announceProfile = argument('--announce', 'reference');
if (announceProfile !== 'reference' && announceProfile !== 'fast') throw new RangeError('announce profile must be reference or fast');
const announceBand = announceProfile === 'fast' ? FAST_ANNOUNCE_BAND : EXPERIMENT_BAND;
const announceRange = `${announceBand.lowHz / 1_000}–${announceBand.highHz / 1_000} kHz`;
const announceDurationMs = announceWaveform(1, announceBand).durationS * 1_000;
const scene = sceneName === 'garden' ? gardenScene() : hillScene();
scene.parties = []; // one booth party, all devices explicitly enrolled below
const directory = resolve(argument('--out'));
await mkdir(directory, { recursive: true });
const data = await readFile(resolve(argument('--pcm')));
if (data.length % 4) throw new RangeError('PCM must be little-endian float32 mono samples');
const decoded = new Float32Array(data.length / 4);
for (let i = 0; i < decoded.length; i++) decoded[i] = data.readFloatLE(i * 4);
const rate = Number(argument('--sample-rate', '48000'));
if (!Number.isFinite(rate) || rate < 24000 || rate > 50400) throw new RangeError('source sample rate must be within 24000..50400 Hz for the Wasm resampler');
const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
const pcm = rate === 48000 ? decoded : dsp.warp(decoded, rate / 48000);
const title = argument('--title', 'local PCM excerpt');
interface Heard { receiver: string; emitter: string; snrDb: number; lagSamples: number; nearestPathErrorMs: number }
interface Capture { receiver: string; windowStartS: number; emitters: string[]; metrics: SpectrumMetrics }
interface Round { name: string; report: CalibrationReport; heard: Heard[]; captures: Capture[] }
const rounds: Round[] = [];
let heard: Heard[] = [], captures: Capture[] = [], lastRequest: MixRequest;
const recordings = new Map<string, Float32Array>();
const allRecordings = new Map<string, { receiver: string; windowStartS: number; emitters: string[]; samples: Float32Array }>();
const noAnnounceRecordings = new Map<string, Float32Array>();
function optionsFor(name: string, current: Scene, kernel: Dsp): CalibrationOptions {
  heard = []; captures = [];
  const renderer = new ProgramRenderer(current, kernel, pcm, {
    cancelProgram: name === 'linear-cancellation', silenceAnnounces: name === 'no-announces',
    onCapture(request, samples) {
      lastRequest = request;
      captures.push({ receiver: request.receiver.id, windowStartS: request.windowStartS,
        emitters: request.emissions.map((e) => e.emitter.id), metrics: spectrumMetrics(kernel, samples) });
      if (name === 'uncancelled' && !recordings.has(request.receiver.id)) recordings.set(request.receiver.id, samples.slice());
      const key = `${request.receiver.id}:${request.windowStartS}`;
      if (name === 'uncancelled') allRecordings.set(key, { receiver: request.receiver.id, windowStartS: request.windowStartS,
        emitters: request.emissions.map((e) => e.emitter.id), samples: samples.slice() });
      if (name === 'no-announces') noAnnounceRecordings.set(key, samples.slice());
    },
  });
  return { announceBand, minimumCoherence: 0.3, render: renderer.render,
    onDetection(receiver, emitter, lagSamples, snrDb) {
      const emission = lastRequest.emissions.find((e) => e.emitter.id === emitter)!;
      const heardS = lastRequest.windowStartS + lagSamples / (current.sampleRate * (1 + lastRequest.receiver.clockDriftPpm * 1e-6));
      const paths = signalPaths(current, emission.emitter, lastRequest.receiver, (announceBand.lowHz + announceBand.highHz) / 2);
      const error = Math.min(...paths.map((p) => Math.abs(heardS - emission.emissionS - p.delayS)));
      heard.push({ receiver, emitter, lagSamples, snrDb, nearestPathErrorMs: error * 1000 });
    } };
}
const simulator = await startSimulator({ port: 0, helperPort: 0, scene, outputCheck: false,
  calibrationDebounceMs: 1_000_000, plannerOptions: { debounceNanos: 0, minIntervalNanos: 0 },
  calibrationOptions: (current, kernel) => optionsFor('uncancelled', current, kernel),
});
let alignment: ReturnType<typeof simulator.simulation.alignment> | undefined;
try {
  const simulation = simulator.simulation;
  const code = simulation.parties().find((party) => party.booth)!.sessionCode;
  for (const device of scene.devices.filter((d) => d.kind === 'phone')) await simulation.join(device.id, code);
  await simulation.update();
  console.log(`${sceneName}: ${simulation.parties().find((p) => p.booth)!.phoneIds.length} phones joined real helper ${simulator.helperUrl}`);
  console.log(`Rendering local PCM and ${announceRange} announces at every microphone…`);
  const report = simulation.calibrate();
  rounds.push({ name: 'uncancelled', report, heard, captures });
  // Allow the real helper to propose plans and every simulated member to verify and acknowledge.
  const deadline = performance.now() + 15_000;
  do {
    await new Promise((r) => setTimeout(r, 100));
    alignment = simulation.alignment();
    if (alignment.planner && alignment.planner.speakers.every((s) => !['aligned', 'wavefront'].includes(s.state) || s.ackedVersion === s.planVersion)) break;
  } while (performance.now() < deadline);
  alignment = simulation.alignment();
  await writeFile(resolve(directory, 'helper-alignment.json'), JSON.stringify(alignment, null, 2));
} finally { await simulator.close(); }
for (const name of ['linear-cancellation', 'no-announces']) {
  console.log(`Rendering control: ${name}…`);
  const report = runCalibration(scene, dsp, optionsFor(name, scene, dsp));
  rounds.push({ name, report, heard, captures });
}
for (const [id, samples] of recordings) await writeFile(resolve(directory, `${id}-microphone.wav`), waveFile(samples));
const audibility: Array<{ receiver: string; windowStartS: number; emitters: string[]; pairingDelta: SpectrumMetrics; audibleSlotRmsSpl: number; maxAudibleWindowSpl: number }> = [];
const worstDeltas = new Map<string, { spl: number; samples: Float32Array }>();
for (const [key, capture] of allRecordings) {
  const { receiver: id, samples, windowStartS, emitters } = capture;
  const control = noAnnounceRecordings.get(key)!;
  const difference = samples.map((v, i) => v - control[i]!);
  const metrics = spectrumMetrics(dsp, difference);
  const audiblePower = metrics.bandRmsDbfs.slice(0, -1).reduce((sum, db) => sum + 10 ** (db / 10), 0);
  const peakSpl = metrics.maxAudibleWindowDbfs + 94 - scene.micSensitivityDbfs;
  audibility.push({ receiver: id, windowStartS, emitters, pairingDelta: metrics,
    audibleSlotRmsSpl: 10 * Math.log10(Math.max(1e-24, audiblePower)) + 94 - scene.micSensitivityDbfs,
    maxAudibleWindowSpl: peakSpl });
  if (!worstDeltas.has(id) || peakSpl > worstDeltas.get(id)!.spl) worstDeltas.set(id, { spl: peakSpl, samples: difference });
}
for (const [id, delta] of worstDeltas) await writeFile(resolve(directory, `${id}-pairing-delta.wav`), waveFile(delta.samples));
const playback = new Map<string, Playback>();
for (const d of scene.devices) {
  const status = alignment?.devices[d.id];
  if (d.kind === 'reference' || (d.kind !== 'pa' && status?.state !== 'accepted')) continue;
  const errorMs = rounds[0]!.report.devices.find((r) => r.id === d.id)?.latency.errorMs ?? 0;
  playback.set(d.id, { delayS: (status?.targetDelayMs ?? 0) / 1000, gainDb: 0, timingErrorS: d.syncErrorS - errorMs / 1000 });
}
console.log(`Rendering planned music (${[...playback.keys()].join(', ')}) at every microphone…`);
const partyRenderer = new ProgramRenderer(scene, dsp, pcm, { playback });
const programPerception = [];
for (const receiver of scene.devices) {
  const samples = partyRenderer.render(scene, { receiver, emissions: [], windowStartS: 12, length: 5 * 48000, random: mulberry32(hashSeed(`program:${receiver.id}`, scene.seed)) });
  programPerception.push({ receiver: receiver.id, metrics: spectrumMetrics(dsp, samples) });
  await writeFile(resolve(directory, `${receiver.id}-planned-music.wav`), waveFile(samples));
}
const rows = rounds.flatMap((round) => scene.devices.flatMap((receiver) => scene.devices.map((emitter) => {
  const heard = round.heard.find((h) => h.receiver === receiver.id && h.emitter === emitter.id);
  return { round: round.name, receiver: receiver.id, emitter: emitter.id, detected: Boolean(heard), ...(heard ?? {}) };
})));
await writeFile(resolve(directory, 'perception.csv'), ['round,receiver,emitter,detected,snrDb,nearestPathErrorMs',
  ...rows.map((r) => [r.round, r.receiver, r.emitter, r.detected, r.snrDb ?? '', r.nearestPathErrorMs ?? ''].join(','))].join('\n') + '\n');
const checks = {
  allMicrophonesRecorded: rounds.every((r) => new Set(r.captures.map((c) => c.receiver)).size === scene.devices.length),
  noFalseDetectionsWithoutAnnounces: rounds.find((r) => r.name === 'no-announces')!.heard.length === 0,
  noWrongArrivals: rounds.filter((r) => r.name !== 'no-announces').every((r) => r.heard.every((h) => h.nearestPathErrorMs <= 1)),
  helperPresent: Boolean(alignment?.planner),
  acceptedPlansAcknowledged: Boolean(alignment?.planner && alignment.planner.speakers.every((s) => !['aligned', 'wavefront'].includes(s.state) || s.ackedVersion === s.planVersion)),
};
const result = { title, scene: sceneName, seed: scene.seed, sampleRate: 48000, sourceSampleRate: rate, excerptSeconds: decoded.length / rate, checks,
  announceBand, announceDurationMs, minimumCoherence: 0.3, audibleOutputChecks: false,
  model: 'Source high-pass above 20 kHz; PCM + probes before 4x oversampled tanh with DAC/ADC filters; 9-band complementary FIRs (2047 taps); map paths; band-centre gain and cos(phase); clock drift, Doppler; frequency-shaped seeded environmental noise; ADC clipping',
  limitations: ['People and animals can hear some above-20-kHz signals. Spectral skirts and distortion can also enter lower bands.',
    'Band-centre propagation and scalar phase are approximations; no nonlinear room acoustics or real hardware measurement.',
    'Excerpt loops; linear cancellation is idealized and leaves nonlinear residuals.',
    'FFT display floor is -120 dBFS per bin; integrated FFT energies exclude floored bins. Values below the floor are not calibrated measurements.',
    'The helper plans from measured reports; a missing/incorrect ultrasonic measurement does not establish audible-band coherence.'],
  devices: scene.devices.map((d) => ({ id: d.id, name: d.name, source: sourceOf(d) })),
  playback: Object.fromEntries(playback), programPerception, audibility, rounds };
await writeFile(resolve(directory, 'report.json'), JSON.stringify(result, null, 2));
const lines = [`# ${sceneName}: ${title}`, '', `${(pcm.length / 48000).toFixed(1)} s excerpt, looped. Actual PCM rendered at 48 kHz through the scene; ${scene.devices.length} microphones and ${scene.devices.length ** 2} emitter/receiver combinations per round.`,
  '', `Pairing uses **${announceRange}** bursts of ${announceDurationMs.toFixed(1)} ms. Audible output checks disabled. No live acoustic emissions.`, '',
  '| Round | Detections | Wrong arrival (>1 ms from any path) | Ranged pairs |', '| --- | ---: | ---: | ---: |',
  ...rounds.map((r) => `| ${r.name} | ${r.heard.length}/${scene.devices.length ** 2} | ${r.heard.filter((h) => h.nearestPathErrorMs > 1).length} | ${r.report.pairs.filter((p) => p.estimatedM !== null && !p.rejected).length} |`), '',
  '## Every peer', '', '| Microphone | Heard emitters | Missing emitters | Clipped samples |', '| --- | --- | --- | ---: |',
  ...scene.devices.map((d) => { const ids = new Set(rounds[0]!.heard.filter((h) => h.receiver === d.id).map((h) => h.emitter));
    return `| ${d.id}: ${d.name} | ${[...ids].join(', ') || 'none'} | ${scene.devices.filter((e) => !ids.has(e.id)).map((e) => e.id).join(', ') || 'none'} | ${rounds[0]!.captures.filter((c) => c.receiver === d.id).reduce((s, c) => s + c.metrics.clipped, 0)} |`; }),
  '', `Planned music emitters: ${[...playback.keys()].join(', ')}. Five seconds rendered at every microphone after accepted target delays settle; all other speakers remain silent.`, '',
  '## Audible-band pairing delta (every slot)', '', 'Difference against the identical no-announce capture, including speaker distortion and ADC clipping. Energy below 20 kHz; strongest 171 ms FFT window, across all slots. Slot RMS is from the slot containing that window. This is an audibility diagnostic, not a guarantee of inaudibility.', '',
  '| Microphone | Audible slot RMS (dB SPL) | Strongest audible window (dB SPL) |', '| --- | ---: | ---: |',
  ...scene.devices.map((d) => {
    const a = audibility.filter((a) => a.receiver === d.id).sort((a, b) => b.maxAudibleWindowSpl - a.maxAudibleWindowSpl)[0]!;
    return `| ${a.receiver} | ${a.audibleSlotRmsSpl.toFixed(1)} | ${a.maxAudibleWindowSpl.toFixed(1)} |`;
  }),
  '', '## Limits', '', ...result.limitations.map((l) => `- ${l}`), '',
  'See report.json for every microphone FFT (8192-point Hann, 50% overlap), detection SNRs and timing errors; perception.csv for all detected/missing combinations; helper-alignment.json for actual proposed/accepted plans. Float WAV files preserve the first slot at every microphone. No track or capture is uploaded.', ''];
await writeFile(resolve(directory, 'REPORT.md'), lines.join('\n'));
console.log(lines.slice(0, 13).join('\n'));
console.log(`Artifacts: ${directory}`);
if (Object.values(checks).some((passed) => !passed)) { console.error('Experiment validation failed:', checks); process.exitCode = 1; }

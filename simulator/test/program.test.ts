import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { before, test } from 'node:test';
import { Dsp } from 'projx-dsp';
import { AnnounceDetector } from '../src/calibration/detect.ts';
import { announceWaveform, FAST_ANNOUNCE_BAND } from '../src/calibration/announce.ts';
import { EXPERIMENT_BAND, programKernels, ProgramRenderer, renderSpeakerPcm } from '../src/calibration/program.ts';
import { runCalibration } from '../src/calibration/run.ts';
import { signalPaths } from '../src/calibration/render.ts';
import { spectrumMetrics, waveFile } from '../src/experiments/metrics.ts';
import { hillScene } from '../src/world/scene.ts';
import { mulberry32 } from '../src/world/random.ts';
let dsp: Dsp;
before(async () => { dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm')))); });
function scene() {
  const s = hillScene();
  s.terrain = { ...s.terrain, hills: [], slopeX: 0, slopeY: 0 };
  s.reflectors = []; s.structures = []; s.noise = [];
  s.ambient.levelDb = -120; s.micSelfNoiseDb = -120;
  s.devices = s.devices.filter((d) => d.id === 'pa' || d.id === 'p1');
  for (const d of s.devices) { d.clockDriftPpm = 0; d.velocity = { x: 0, y: 0 }; }
  return s;
}
const music = Float32Array.from({ length: 48000 }, (_, i) => 0.4 * Math.sin(2 * Math.PI * 1000 * i / 48000) + 0.3 * Math.cos(2 * Math.PI * 750 * i / 48000));
test('PCM filters reconstruct one impulse, including the ultrasonic bands', () => {
  const filters = programKernels();
  for (let i = 0; i < filters[0]!.length; i++) {
    const sum = filters.reduce((s, k) => s + k[i]!, 0);
    assert.ok(Math.abs(sum - (i === 1023 ? 1 : 0)) < 1e-7);
  }
});
test('20.1–22.5 kHz reference detects the PCM-rendered fractional acoustic arrival', () => {
  const s = scene(); s.musicDuringCalibration = false;
  const emitter = s.devices[1]!, receiver = emitter;
  emitter.speaker.drive = 0;
  const renderer = new ProgramRenderer(s, dsp, music);
  const emissionS = 0.050003, waveform = announceWaveform(7, EXPERIMENT_BAND);
  const recording = renderer.render(s, { receiver, emissions: [{ emitter, emissionS, waveform }], windowStartS: 0, length: 48000, random: mulberry32(42) });
  const detector = new AnnounceDetector(dsp, 48000, [7, 8], 8192, EXPERIMENT_BAND);
  const detection = detector.detect(recording, [7, 8]);
  assert.ok(detection.detections.has(7));
  assert.ok(!detection.detections.has(8));
  const expected = (emissionS + signalPaths(s, emitter, receiver, 21300)[0]!.delayS) * 48000;
  assert.ok(Math.abs(detection.detections.get(7)!.lagSamples - expected) < 2, `${detection.detections.get(7)!.lagSamples} vs ${expected}`);
  assert.throws(() => announceWaveform(1, { lowHz: 0, highHz: 2400 }), RangeError);
  assert.throws(() => new AnnounceDetector(dsp, 44100, [1], 8192, EXPERIMENT_BAND), RangeError);
});

test('the 100 ms fast announce keeps all hops and identifies the fractional arrival in offline PCM', () => {
  const s = scene(); s.musicDuringCalibration = false;
  const emitter = s.devices[1]!;
  emitter.speaker.drive = 0;
  const renderer = new ProgramRenderer(s, dsp, music);
  const waveform = announceWaveform(7, FAST_ANNOUNCE_BAND);
  const reference = announceWaveform(7, EXPERIMENT_BAND);
  assert.equal(waveform.segmentsHz.length, reference.segmentsHz.length);
  assert.ok(waveform.segmentsHz.every((hz) => hz >= 20_500 && hz <= 23_400));
  assert.ok(waveform.durationS < 0.84 * reference.durationS);
  const emissionS = 0.050003;
  const capture = { receiver: emitter, windowStartS: 0, length: 48_000 };
  const recording = renderer.render(s, { ...capture, emissions: [{ emitter, emissionS, waveform }], random: mulberry32(42) });
  const quiet = renderer.render(s, { ...capture, emissions: [], random: mulberry32(42) });
  const detector = new AnnounceDetector(dsp, 48_000, [7, 8], 8192, FAST_ANNOUNCE_BAND, 0.3);
  const detection = detector.detect(recording, [7, 8]);
  assert.deepEqual([...detection.detections.keys()], [7]);
  const expected = (emissionS + signalPaths(s, emitter, emitter, 21_950)[0]!.delayS) * 48_000;
  assert.ok(Math.abs(detection.detections.get(7)!.lagSamples - expected) < 2);
  assert.equal(detector.detect(quiet, [7, 8]).detections.size, 0);
});
test('known linear music cancels; nonlinear speaker distortion remains in real PCM', () => {
  const s = scene(); s.musicDuringCalibration = true; s.programCancellationDb = 100;
  const pa = s.devices[0]!; pa.speaker.drive = 0;
  const request = () => ({ receiver: pa, emissions: [], windowStartS: 1, length: 48000, random: mulberry32(42) });
  const raw = new ProgramRenderer(s, dsp, music).render(s, request());
  const linear = new ProgramRenderer(s, dsp, music, { cancelProgram: true }).render(s, request());
  const power = (v: Float32Array) => dsp.analyzeLevel(v).sumSquares;
  assert.ok(power(linear) < power(raw) * 1e-8);
  pa.speaker.drive = 2;
  const nonlinear = new ProgramRenderer(s, dsp, music, { cancelProgram: true }).render(s, request());
  assert.ok(power(nonlinear) > power(raw) * 1e-4);
  const metric = spectrumMetrics(dsp, raw);
  assert.ok(metric.bandRmsDbfs[2]! > metric.bandRmsDbfs[7]! + 30);
  const bytes = waveFile(raw);
  const view = new DataView(bytes.buffer);
  assert.equal(view.getUint32(24, true), 48000);
  assert.equal(view.getFloat32(44, true), raw[0]);
  assert.throws(() => new ProgramRenderer(s, dsp, new Float32Array()), RangeError);
});
test('coherence gate rejects transient tonal music accepted by a CFAR-only detector', () => {
  const recording = Float32Array.from({ length: 96000 }, (_, i) => {
    const local = i - 24000;
    return local >= 0 && local < 4000 ? 0.05 * Math.sin(2 * Math.PI * 21450 * local / 48000) * Math.sin(Math.PI * local / 4000) ** 2 : 0;
  });
  const unsafe = new AnnounceDetector(dsp, 48000, [1, 2, 3, 4], 8192, EXPERIMENT_BAND);
  assert.ok(unsafe.detect(recording, [1, 2, 3, 4]).detections.size > 0);
  const safe = new AnnounceDetector(dsp, 48000, [1, 2, 3, 4], 8192, EXPERIMENT_BAND, 0.3);
  assert.equal(safe.detect(recording, [1, 2, 3, 4]).detections.size, 0);
});

test('analog oversampling removes the audible alias of an ultrasonic third harmonic', () => {
  const signal = Float32Array.from({ length: 48000 }, (_, i) => 0.5 * Math.sin(2 * Math.PI * 21000 * i / 48000));
  const naive = signal.map((v) => Math.tanh(1.2 * v) / 1.2);
  const analog = renderSpeakerPcm(dsp, signal, 1.2).slice(2048, -2048);
  const naiveMetrics = spectrumMetrics(dsp, naive);
  const analogMetrics = spectrumMetrics(dsp, analog);
  assert.ok(naiveMetrics.bandRmsDbfs[5]! > -60);
  assert.ok(analogMetrics.bandRmsDbfs[5]! < -85, `${analogMetrics.bandRmsDbfs[5]} dBFS`);
  assert.ok(analogMetrics.bandRmsDbfs[7]! > -20);
});

test('calibration hooks use rendered PCM and report each accepted code without changing the default path', () => {
  const s = scene(); s.musicDuringCalibration = false;
  const renderer = new ProgramRenderer(s, dsp, music);
  const heard: string[] = [];
  const report = runCalibration(s, dsp, { announceBand: EXPERIMENT_BAND, minimumCoherence: 0.3,
    render: renderer.render, onDetection: (r, e) => { heard.push(`${r}>${e}`); } });
  assert.ok(report.probe.includes('20100–22500'));
  assert.ok(heard.length > 0);
  assert.equal(new Set(heard).size, heard.length);
  assert.equal(report.detectionRate, Math.round(heard.length / s.devices.length ** 2 * 1000) / 1000);
  assert.throws(() => new ProgramRenderer(s, dsp, music, { playback: new Map([['pa', { delayS: 0, timingErrorS: 0, gainDb: 1 }]]) }), RangeError);
});

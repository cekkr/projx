// Offline comparison of acoustic redundancy and network-confirmed announce slots.
import type { Dsp } from 'projx-dsp';
import { AcousticPlanner } from 'projx-node-helper/spatial';
import { capabilitiesOf } from '../party/alignment.ts';
import { ANNOUNCE_CODES, announceWaveform, FAST_ANNOUNCE_BAND } from '../calibration/announce.ts';
import { AnnounceDetector } from '../calibration/detect.ts';
import { passesLocationGate } from '../calibration/estimate.ts';
import { PROGRAM_SAMPLE_RATE, ProgramRenderer } from '../calibration/program.ts';
import type { Waveform } from '../calibration/probe.ts';
import { localTime, signalPaths, splToDigital, type MixRequest } from '../calibration/render.ts';
import { coarseLocation, firstArrival, OBSERVATION_BAND } from '../calibration/run.ts';
import { simulateDelivery } from '../transport/delivery.ts';
import { speedOfSound } from '../world/atmosphere.ts';
import { boothScene } from '../world/booth.ts';
import { gaussian, hashSeed, mulberry32 } from '../world/random.ts';
import { scaleClockSync, type Device } from '../world/scene.ts';
import { danceLoop } from './codec-bench.ts';
import { PCM_DBFS_FLOOR, spectrumMetrics } from './metrics.ts';

export const STRESS_CASES = ['clean', 'speaker-saturation', 'adc-saturation', 'impulses', 'interference', 'mixed'] as const;
export type StressCase = (typeof STRESS_CASES)[number];
const FS = PROGRAM_SAMPLE_RATE;
const FRAME_S = 0.02;
const SLOT_S = 0.6;
const LEAD_S = 0.12;
/** Descriptors are sent 30 ms before their associated capture window opens. */
const METADATA_LEAD_S = 0.15;
/** Record through the last full spectrum window within the slot (8192-point FFT, 50% overlap). */
const WINDOW_SAMPLES = 7 * 4_096;
const MATCH_S = 0.001;
const BAND = FAST_ANNOUNCE_BAND;
const BAND_CENTRE_HZ = (BAND.lowHz + BAND.highHz) / 2;

interface Slot {
  codes: readonly number[];
  offsets: readonly number[];
  waveform: Waveform;
}

/** Extra duration comes from a distinct code at the same peak level, with the same frequency limits. */
function announceSlot(codes: readonly [number] | readonly [number, number]): Slot {
  const first = announceWaveform(codes[0], BAND);
  if (codes[1] === undefined) return { codes, offsets: [0], waveform: first };
  const second = announceWaveform(codes[1], BAND);
  const offsetS = first.durationS + 0.012;
  const durationS = offsetS + second.durationS;
  return { codes, offsets: [0, offsetS], waveform: {
    ...first, name: `${first.name} then ${second.name}`, durationS, segmentsHz: [...first.segmentsHz, ...second.segmentsHz],
    rms: first.rms * Math.sqrt((first.durationS + second.durationS) / durationS),
    segmentAt: (t) => t < offsetS ? first.segmentAt(t) : first.segmentsHz.length + second.segmentAt(t - offsetS),
    at: (t, phase) => t < offsetS ? first.at(t, phase) : second.at(t - offsetS, phase),
  } };
}

/** Evidence can recover a missing arrival. Conflicting timestamps leave the path unmeasured. */
export function agreeOnArrival(estimates: ReadonlyArray<number | null>): number | null {
  const valid = estimates.filter((value) => value !== null);
  if (!valid.length || Math.max(...valid) - Math.min(...valid) > MATCH_S) return null;
  return valid.reduce((sum, value) => sum + value, 0) / valid.length;
}

/** Paired seeded interference is applied consistently to captures with and without the source. */
export function calibrationDisturbance(kind: StressCase, seed: number, mixRms: number, band: { lowHz: number; highHz: number } = BAND) {
  return (request: MixRequest, input: Float32Array) => {
    const random = mulberry32(hashSeed(`${request.receiver.id}:${request.windowStartS}`, seed));
    if (kind === 'adc-saturation' || kind === 'mixed') {
      const gain = 18 + 34 * random();
      const start = Math.round((0.08 + 0.12 * random()) * FS);
      const end = Math.min(input.length, start + Math.round((0.04 + 0.12 * random()) * FS));
      for (let i = start; i < end; i++) input[i]! *= gain;
    }
    if (kind === 'impulses' || kind === 'mixed') {
      const normal = gaussian(random);
      for (let burst = 0; burst < 5; burst++) {
        const start = Math.round((0.06 + 0.28 * random()) * FS);
        const rms = mixRms * (20 + 120 * random());
        for (let i = start; i < Math.min(input.length, start + 300); i++) input[i]! += rms * normal() * Math.exp(-(i - start) / 85);
      }
    }
    if (kind === 'interference' || kind === 'mixed') {
      const hz = band.lowHz + (band.highHz - band.lowHz) * random();
      const phase = 2 * Math.PI * random();
      const start = Math.round((0.04 + 0.09 * random()) * FS);
      const length = Math.round((0.08 + 0.14 * random()) * FS);
      const amplitude = mixRms * (2 + 16 * random());
      for (let i = 0; i < length && start + i < input.length; i++) {
        input[start + i]! += amplitude * Math.sin(2 * Math.PI * hz * i / FS + phase) * Math.sin(Math.PI * i / length) ** 2;
      }
    }
  };
}

function clippedSamples(samples: Float32Array): number {
  return samples.reduce((sum, value) => sum + Number(Math.abs(value) === 1), 0);
}

type Timings = ReadonlyArray<number | null>;
interface Capture {
  estimates: Timings;
  noAnnounceDetections: number;
  peakLeakageDbfs: number;
  clipped: number;
  belowLeakageFloor: boolean;
}

/** Core planner scoring uses settled delays and ideal program delivery to isolate measured timing. */
function scoreSynchronization(pa: Device, phones: readonly Device[], estimates: Timings, trueTravelS: readonly number[], assumedSelfS: number, c: number) {
  const planner = new AcousticPlanner();
  planner.addMember(pa.id, 'host');
  planner.report(pa.id, { ...capabilitiesOf(pa, 0), observations: [] }, 0);
  for (const [index, phone] of phones.entries()) {
    planner.addMember(phone.id, 'speaker');
    const travelS = estimates[index];
    if (travelS == null) continue;
    planner.report(phone.id, { ...capabilitiesOf(phone, 0), observations: [{
      peerId: pa.id, band: OBSERVATION_BAND, ageNanos: 0, relevance: 1,
      propagationNanos: Math.round(travelS * 1e9), sigmaNanos: Math.round(Math.hypot(0.00006, phone.clockUncertaintyS) * 1e9),
    }, {
      peerId: phone.id, band: OBSERVATION_BAND, ageNanos: 0, relevance: 1,
      propagationNanos: Math.round(assumedSelfS * 1e9), sigmaNanos: 60_000,
    }] }, 0);
  }
  const plans = planner.solve(0);
  const residualMs = phones.flatMap((phone, index) => {
    const plan = plans.get(phone.id);
    return plan ? [1_000 * (plan.delayNanos / 1e9 + phone.syncErrorS + phone.selfDistanceM / c - trueTravelS[index]!)] : [];
  });
  return {
    candidates: estimates.filter((delay) => delay !== null).length,
    planned: residualMs.length,
    within1Ms: residualMs.filter((ms) => Math.abs(ms) <= 1).length,
    maxAbsErrorMs: residualMs.length ? Math.max(...residualMs.map(Math.abs)) : null,
  };
}

export function runCalibrationStress(dsp: Dsp, seed: number, cases: readonly StressCase[] = STRESS_CASES) {
  const scene = scaleClockSync(boothScene(), 0.35);
  scene.seed = seed;
  scene.musicDuringCalibration = true;
  const pa = scene.devices.find((device) => device.kind === 'pa')!;
  const phones = scene.devices.filter((device) => device.kind === 'phone');
  const snap = [pa, ...phones];
  const { gps } = coarseLocation(scene, snap);
  const ranges = phones.map((_, i) => Math.hypot(gps[i + 1]!.x - gps[0]!.x, gps[i + 1]!.y - gps[0]!.y));
  const c = speedOfSound(scene.air.temperatureC);
  const sigmaM = scene.estimator.gpsSigmaM * Math.SQRT2;
  const rangeMarginM = Math.max(15, 4 * sigmaM);
  const assumedSelfS = scene.estimator.phoneSelfDistanceM / speedOfSound(scene.estimator.temperatureC);
  const truth = phones.map((phone) => firstArrival(signalPaths(scene, pa, phone, BAND_CENTRE_HZ))!.delayS);
  const trueProgram = phones.map((phone) => firstArrival(signalPaths(scene, pa, phone, 1_000))!.delayS);
  // Use the existing seeded downlink model for descriptors. Model a congested cell and the booth's
  // three-hop Bluetooth mesh separately; send the same descriptor over either/both routes.
  const network = {
    ...scene.network, frameS: FRAME_S, measureS: 0, playS: 2, encodeS: 0, bitrateKbps: 32,
    cells: scene.network.cells.map((cell) => ({ ...cell, backgroundLoad: 0.90 })),
    bluetooth: { ...scene.network.bluetooth, hopS: 0.035, hopJitterS: 0.02, lossPerHop: 0.12 },
  };
  const ids = phones.map((phone) => phone.id);
  const internet = simulateDelivery(scene, network, { deviceIds: ids, mode: 'internet' }).availability;
  const bluetooth = simulateDelivery(scene, { ...network, cells: [] }, { deviceIds: ids, mode: 'hybrid' }).availability;
  const timely = (route: typeof internet, index: number, attempt: number) =>
    route.get(ids[index]!)![Math.round(attempt * SLOT_S / FRAME_S)]! <= METADATA_LEAD_S;
  const hasMetadata = (index: number, attempt: number) => timely(internet, index, attempt) || timely(bluetooth, index, attempt);
  const music = danceLoop(2, seed);
  const detector = new AnnounceDetector(dsp, FS, undefined, 8192, BAND, 0.3);
  const originalDrive = pa.speaker.drive;
  const code = Math.floor(mulberry32(hashSeed('announce-codes', seed))() * ANNOUNCE_CODES);
  const primary = announceSlot([code + 1]);
  const longer = announceSlot([code + 1, (code + 5) % ANNOUNCE_CODES + 1]);
  const retry = announceSlot([(code + 10) % ANNOUNCE_CODES + 1]);
  return cases.map((kind) => {
    const key = hashSeed(kind, seed);
    const random = mulberry32(key);
    pa.speaker.drive = kind === 'speaker-saturation' || kind === 'mixed' ? 4 + 8 * random() : originalDrive;
    const renderer = new ProgramRenderer(scene, dsp, music, { disturbMicrophone: calibrationDisturbance(kind, key, splToDigital(scene, 65)) });
    const render = (receiver: Device, attempt: number, slot?: Slot) => {
      const windowStartS = attempt * SLOT_S;
      return renderer.render(scene, { receiver, windowStartS, length: WINDOW_SAMPLES,
        emissions: slot ? [{ emitter: pa, emissionS: windowStartS + LEAD_S, waveform: slot.waveform }] : [],
        random: mulberry32(hashSeed(`${attempt}:${receiver.id}`, key)),
      });
    };
    const controls = [0, 1].map((attempt) => snap.map((receiver) => render(receiver, attempt)));
    const capture = (slot: Slot, attempt: number): Capture => {
      let peakLeakageDbfs = PCM_DBFS_FLOOR;
      let noAnnounceDetections = 0;
      let clipped = 0;
      let controlClipped = 0;
      const estimates: Array<number | null> = [];
      for (const [i, receiver] of snap.entries()) {
        const pcm = render(receiver, attempt, slot);
        const control = controls[attempt]![i]!;
        const delta = pcm.map((value, s) => value - control[s]!);
        peakLeakageDbfs = Math.max(peakLeakageDbfs, spectrumMetrics(dsp, delta).maxAudibleWindowDbfs);
        clipped += clippedSamples(pcm);
        controlClipped += clippedSamples(control);
        if (i === 0) continue; // Include the booth microphone in the leakage screen only.
        const detect = (recording: Float32Array) => {
          const windowStartS = attempt * SLOT_S;
          // The simulated clock estimate has a residual. Network arrival time is never substituted for acoustic time.
          const localStartS = localTime(receiver, windowStartS);
          return agreeOnArrival(slot.codes.map((expected, k) => {
            const rangeM = ranges[i - 1]!;
            const offsetS = LEAD_S + slot.offsets[k]!;
            const durationS = announceWaveform(expected, BAND).durationS;
            const first = Math.max(0, Math.floor((offsetS + Math.max(0, rangeM - rangeMarginM) / c - MATCH_S) * FS));
            const last = Math.ceil((offsetS + (rangeM + rangeMarginM) / c + durationS + MATCH_S) * FS);
            const detection = detector.detect(recording.subarray(first, last), [expected]).detections.get(expected);
            if (!detection) return null;
            const at = first + detection.lagSamples;
            const samples = recording.subarray(Math.max(0, Math.round(at)), Math.round(at + durationS * FS));
            if (samples.length < Math.floor(durationS * FS) || clippedSamples(samples) > samples.length * 0.01) return null;
            const travelS = localStartS - receiver.clockOffsetS - receiver.syncErrorS + at / FS - windowStartS - offsetS;
            return travelS >= 0 && travelS <= 0.25 && passesLocationGate(travelS * c, rangeM, sigmaM)
              ? travelS : null;
          }));
        };
        estimates.push(detect(pcm));
        noAnnounceDetections += Number(detect(control) !== null);
      }
      return { estimates, noAnnounceDetections, peakLeakageDbfs, clipped, belowLeakageFloor:
        peakLeakageDbfs === PCM_DBFS_FLOOR && clipped === 0 && controlClipped === 0 };
    };
    const first = capture(primary, 0);
    const extended = capture(longer, 0);
    const second = capture(retry, 1);
    const policy = (name: string, estimates: Timings, screened: Timings, onAirMs: number, lastProbeEndMs = onAirMs) => ({
      name, onAirMs, lastProbeEndMs,
      ...scoreSynchronization(pa, phones, estimates, trueProgram, assumedSelfS, c),
      badArrivals: estimates.filter((delay, i) => delay !== null && Math.abs(delay + phones[i]!.syncErrorS - truth[i]!) > MATCH_S).length,
      screenedPlans: scoreSynchronization(pa, phones, screened, trueProgram, assumedSelfS, c).planned,
    });
    const filter = (capture: Capture, eligible: (i: number) => boolean, screened: boolean) =>
      capture.estimates.map((value, i) => eligible(i) && (!screened || capture.belowLeakageFloor) ? value : null);
    const once = (name: string, capture: Capture, slot: Slot, eligible: (i: number) => boolean) =>
      policy(name, filter(capture, eligible, false), filter(capture, eligible, true), slot.waveform.durationS * 1_000);
    const initial = filter(first, (i) => hasMetadata(i, 0), false);
    const needsRetry = initial.includes(null);
    const combine = (screened: boolean, requireConfirmation = false) => {
      const values = filter(first, (i) => hasMetadata(i, 0), screened);
      const retries = filter(second, (i) => (needsRetry || requireConfirmation) && hasMetadata(i, 1), screened);
      return values.map((value, i) => {
        const recovered = retries[i]!;
        if (requireConfirmation && (value === null || recovered === null)) return null;
        return agreeOnArrival([value, recovered]);
      });
    };
    return {
      kind, seed, speakerDrive: pa.speaker.drive,
      metadata: [0, 1].map((attempt) => ids.map((deviceId, i) => ({ deviceId, internet: timely(internet, i, attempt), bluetooth: timely(bluetooth, i, attempt) }))),
      captures: { first, extended, retry: second },
      policies: [
        once('acoustic baseline', first, primary, () => true),
        once('internet', first, primary, (i) => timely(internet, i, 0)),
        once('Bluetooth', first, primary, (i) => timely(bluetooth, i, 0)),
        once('either route', first, primary, (i) => hasMetadata(i, 0)),
        once('either route + longer', extended, longer, (i) => hasMetadata(i, 0)),
        policy('either route + retry', combine(false), combine(true),
          (primary.waveform.durationS + (needsRetry ? retry.waveform.durationS : 0)) * 1_000,
          (needsRetry ? SLOT_S + retry.waveform.durationS : primary.waveform.durationS) * 1_000),
        policy('either route + confirmation', combine(false, true), combine(true, true),
          (primary.waveform.durationS + retry.waveform.durationS) * 1_000, (SLOT_S + retry.waveform.durationS) * 1_000),
      ],
    };
  });
}

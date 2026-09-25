// The simulated venue: terrain, the DJ booth's PA, speaker phones, a floor reference device,
// reflecting surfaces (echo sources), noise sources, air, and the calibration probe. Plain data, so
// the server can send it to the dashboard and tests can build small variants.

import type { Structure } from './structures.ts';
import type { TerrainSpec } from './terrain.ts';

export type DeviceKind = 'pa' | 'phone' | 'reference';

export interface Device {
  id: string;
  name: string;
  /** `pa`: the DJ booth's main speakers (and the DJ app's microphone). `reference`: a device on the
   *  dance floor at the listening point; it takes part in calibration but plays no music. */
  kind: DeviceKind;
  x: number;
  y: number;
  /** Loudspeaker height above the ground, metres. */
  above: number;
  /** Direction the loudspeaker faces, degrees clockwise from north. Only the PA is directional. */
  facingDeg: number;
  /** Probe level: RMS sound pressure level in the probe band at 1 m on axis, dB SPL. */
  probeLevelDb: number;
  /** Music level: overall SPL at 1 m on axis at full volume, dB SPL. */
  programLevelDb: number;
  /** True distance from this device's loudspeaker to its own microphone, metres. */
  selfDistanceM: number;
  /** True output latency: from a scheduled frame to sound leaving the loudspeaker, seconds. */
  outputLatencyS: number;
  /** Local clock minus reference clock, seconds (any size; two-way ranging cancels it). */
  clockOffsetS: number;
  /** Local sample clock error, parts per million. */
  clockDriftPpm: number;
  /** Residual clock-sync error after docs/PROTOCOL.md §2: playback lands this late, seconds. */
  syncErrorS: number;
  /** The uncertainty the device's §2 estimator reports (half the best round trip), seconds. */
  clockUncertaintyS: number;
  /** Microphone offset from the loudspeaker, when it is not built into the same box (the DJ app's
   *  microphone near the PA). Absent means the microphone sits at the loudspeaker. */
  mic?: { dx: number; dy: number; above: number };
  /** Simulates a phone whose location permission is off. */
  locationOff?: boolean;
  /**
   * Loudspeaker: −3 dB corners of its passband (second-order roll-offs), and its soft-clipping drive
   * (0 is linear; 1 squeezes a full-scale peak by about 2.4 dB and adds harmonics and intermodulation).
   */
  speaker: { lowCutHz: number; highCutHz: number; drive: number };
  /** Microphone upper −3 dB corner, Hz. */
  micHighCutHz: number;
}

export interface Reflector {
  id: string;
  name: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Absolute heights of the reflecting face, metres. */
  bottom: number;
  top: number;
  /** Reflection loss, dB (≤ 0). */
  reflectionDb: number;
}

export interface NoiseSource {
  id: string;
  name: string;
  x: number;
  y: number;
  /** SPL at 1 m in a 1 kHz-wide band centred on 1 kHz, dB. */
  levelDb: number;
  /** Spectral slope above 1 kHz, dB per octave (negative: less energy at high frequencies). */
  slopeDbPerOctave: number;
}

export interface ProbeSpec {
  name: string;
  lowHz: number;
  highHz: number;
  durationS: number;
}

/** Probe presets: the inaudible band the product wants, a borderline band, and an audible one. */
export const PROBES: Readonly<Record<string, ProbeSpec>> = {
  ultrasonic: { name: 'Near-ultrasonic 18–20 kHz', lowHz: 18_000, highHz: 20_000, durationS: 0.05 },
  high: { name: 'High 14–16 kHz (audible to some)', lowHz: 14_000, highHz: 16_000, durationS: 0.05 },
  audible: { name: 'Audible 2–6 kHz (masked by music)', lowHz: 2_000, highHz: 6_000, durationS: 0.05 },
};

/** Another DJ set nearby, simulated as a helper session so phones can discover and join it. */
export interface VirtualParty {
  id: string;
  name: string;
  x: number;
  y: number;
}

/** What the calibration algorithm assumes, as opposed to the ground truth above. */
export interface EstimatorAssumptions {
  /** Air temperature the devices believe (for example from a weather service), °C. */
  temperatureC: number;
  /** Nominal speaker-to-microphone distance of a phone, metres. */
  phoneSelfDistanceM: number;
  /** PA-to-DJ-microphone distance the DJ app assumes, metres. */
  paSelfDistanceM: number;
  /** Probe detector: matched filter with CFAR (default) or GCC-PHAT, for comparison. */
  detector: 'matched' | 'phat';
  /** Standard deviation of GPS position error, metres. */
  gpsSigmaM: number;
  /** Standard deviation of GPS/barometer altitude error, metres. */
  altitudeSigmaM: number;
}

export interface Scene {
  terrain: TerrainSpec;
  devices: Device[];
  reflectors: Reflector[];
  /** Buildings and walls: they block, transmit, diffract and reflect sound. */
  structures: Structure[];
  noise: NoiseSource[];
  parties: VirtualParty[];
  /** Where the crowd listens; the reference device stands here. */
  listeningPoint: { x: number; y: number };
  air: { temperatureC: number; humidityPercent: number };
  /** Background noise: SPL in a 1 kHz band at 1 kHz, and its slope per octave. */
  ambient: { levelDb: number; slopeDbPerOctave: number };
  /** Whether the PA plays music during calibration (its high band then masks the probes). */
  musicDuringCalibration: boolean;
  /** How much of the music each microphone removes, dB. Every device knows the program audio (the
   *  DJ app sends it; phones play it), so it can subtract it like acoustic echo cancellation. */
  programCancellationDb: number;
  probe: ProbeSpec;
  sampleRate: number;
  /** Microphone sensitivity: digital RMS level for 94 dB SPL, dBFS. */
  micSensitivityDbfs: number;
  /** Microphone self-noise over 20 kHz, dB SPL. */
  micSelfNoiseDb: number;
  /** Reach radius around each member of a party, metres (docs/PROTOCOL.md §8). */
  reachMeters: number;
  /**
   * How far ahead AppX could feed the booth PA, seconds. 0 is today's DJ app: the mixer drives the
   * PA, so its delay window is {0, 0} and speakers farther from a listener than the PA cannot align.
   * A look-ahead lets the planner delay the PA as well (P2P model §3).
   */
  paLookaheadS: number;
  /** Announces: coded near-ultrasonic signals that identify each device, emitted in this many shared
   *  time slots (see calibration/announce.ts). Devices use their probe level. */
  announce: { slots: number };
  /** Calibration signal: one probe per device in its own slot, or coded announces in shared slots. */
  calibrationMode: 'probe' | 'announce';
  estimator: EstimatorAssumptions;
  seed: number;
}

export const LISTENER_HEIGHT_M = 1.7;

function phone(id: string, name: string, x: number, y: number, index: number): Device {
  // Varied but deterministic device properties: Bluetooth-like latencies on some phones.
  const latencies = [0.045, 0.21, 0.06, 0.18, 0.05, 0.24, 0.07, 0.19, 0.055, 0.23];
  const selfDistances = [0.09, 0.12, 0.08, 0.14, 0.1, 0.11, 0.13, 0.09, 0.12, 0.1];
  const syncErrorsMs = [0.4, -0.7, 1.1, -0.3, 0.8, -1.2, 0.2, 0.9, -0.6, 1.4];
  // Small loudspeakers: no bass, varied treble (some barely reach the announce band), some distortion.
  const highCuts = [20_000, 18_500, 21_000, 17_000, 19_500, 20_500, 18_000, 21_500, 19_000, 16_500];
  const drives = [0.6, 1.0, 0.4, 1.2, 0.8, 0.5, 1.1, 0.7, 0.9, 1.3];
  return {
    id, name, kind: 'phone', x, y, above: 1.4, facingDeg: 0,
    probeLevelDb: 72,
    programLevelDb: 88,
    selfDistanceM: selfDistances[index % 10] ?? 0.1,
    outputLatencyS: latencies[index % 10] ?? 0.05,
    clockOffsetS: 1_000 + 37.3 * index,
    clockDriftPpm: ((index * 7) % 41) - 20,
    syncErrorS: (syncErrorsMs[index % 10] ?? 0) / 1000,
    clockUncertaintyS: Math.max(0.25, 1.25 * Math.abs(syncErrorsMs[index % 10] ?? 0)) / 1000,
    speaker: { lowCutHz: 250 + 20 * (index % 5), highCutHz: highCuts[index % 10] ?? 20_000, drive: drives[index % 10] ?? 0.8 },
    micHighCutHz: 21_000,
  };
}

/**
 * The default venue: a 400 × 300 m area with a 12 m hill east of the dance floor, a lower rise to the
 * south-west, a rock face north-west (strong echo), and a barn to the south-east.
 */
export function hillScene(): Scene {
  const phones: Array<[string, string, number, number]> = [
    ['p1', 'Floor left', -18, 8],
    ['p2', 'Floor right', 20, 12],
    ['p3', 'Bar', -45, -30],
    ['p4', 'Hill slope', 55, 35],
    ['p5', 'Hilltop', 95, 55],
    ['p6', 'Behind the hill', 150, 85],
    ['p7', 'Under the rock face', -40, 72],
    ['p8', 'Meadow', -95, 30],
    ['p9', 'Far meadow', -165, -20],
    ['p10', 'Parking', 60, -95],
  ];
  return {
    terrain: {
      bounds: { minX: -200, maxX: 200, minY: -150, maxY: 150 },
      base: 0,
      slopeX: 0.004,
      slopeY: 0.012,
      hills: [
        { x: 95, y: 55, height: 12, radius: 42 },
        { x: -120, y: -80, height: 6, radius: 38 },
        { x: 10, y: 125, height: 5, radius: 55 },
      ],
    },
    devices: [
      {
        id: 'pa', name: 'DJ booth PA', kind: 'pa', x: 0, y: -22, above: 3, facingDeg: 0,
        probeLevelDb: 104, programLevelDb: 118, selfDistanceM: 3.5, outputLatencyS: 0.012,
        clockOffsetS: 0, clockDriftPpm: 0, syncErrorS: 0, clockUncertaintyS: 0,
        // The DJ laptop's microphone, 3 m in front of the PA at desk height.
        mic: { dx: 0, dy: 3, above: 1.2 },
        speaker: { lowCutHz: 35, highCutHz: 22_000, drive: 0.3 },
        micHighCutHz: 19_000,
      },
      {
        ...phone('ref', 'Floor reference', 0, 0, 0),
        kind: 'reference',
        outputLatencyS: 0.04,
        syncErrorS: 0.0003,
        clockUncertaintyS: 0.0004,
      },
      ...phones.map(([id, name, x, y], index) => phone(id, name, x, y, index + 1)),
    ],
    reflectors: [
      { id: 'rock', name: 'Rock face', x1: -80, y1: 95, x2: -5, y2: 108, bottom: -1, top: 20, reflectionDb: -2 },
      { id: 'barn', name: 'Barn', x1: 110, y1: -72, x2: 148, y2: -48, bottom: -1, top: 7, reflectionDb: -4 },
    ],
    structures: [
      {
        id: 'clubhouse', name: 'Club house', kind: 'building', height: 6, surfaceDensityKgM2: 250, reflectionDb: -3,
        footprint: [{ x: 30, y: -78 }, { x: 58, y: -78 }, { x: 58, y: -56 }, { x: 30, y: -56 }],
      },
      {
        id: 'containers', name: 'Container row', kind: 'wall', height: 2.6, surfaceDensityKgM2: 16, reflectionDb: -1,
        footprint: [{ x: -32, y: -42 }, { x: -28, y: -12 }],
      },
      {
        id: 'tent', name: 'Chill-out tent', kind: 'building', height: 4, surfaceDensityKgM2: 1.2, reflectionDb: -6,
        footprint: [{ x: -75, y: 5 }, { x: -60, y: 5 }, { x: -60, y: 25 }, { x: -75, y: 25 }],
      },
    ],
    noise: [
      { id: 'generator', name: 'Generator', x: -32, y: -58, levelDb: 86, slopeDbPerOctave: -6 },
      { id: 'crowd', name: 'Crowd', x: 0, y: 4, levelDb: 78, slopeDbPerOctave: -8 },
    ],
    parties: [
      { id: 'beach', name: 'Beach Stage', x: 175, y: -125 },
      { id: 'warehouse', name: 'Warehouse 9', x: -185, y: 120 },
    ],
    listeningPoint: { x: 0, y: 0 },
    air: { temperatureC: 18, humidityPercent: 60 },
    ambient: { levelDb: 42, slopeDbPerOctave: -6 },
    musicDuringCalibration: true,
    programCancellationDb: 25,
    probe: PROBES.ultrasonic!,
    sampleRate: 48_000,
    micSensitivityDbfs: -26,
    micSelfNoiseDb: 30,
    reachMeters: 100,
    paLookaheadS: 1,
    announce: { slots: 3 },
    calibrationMode: 'announce',
    estimator: { temperatureC: 20, phoneSelfDistanceM: 0.1, paSelfDistanceM: 3.5, detector: 'matched', gpsSigmaM: 4, altitudeSigmaM: 1.5 },
    seed: 20260925,
  };
}

/** Band level at `frequencyHz` over `bandwidthHz` for a spectrum given at 1 kHz (1 kHz band) with a slope. */
export function bandLevelDb(levelAt1k: number, slopeDbPerOctave: number, frequencyHz: number, bandwidthHz: number): number {
  return levelAt1k + slopeDbPerOctave * Math.log2(frequencyHz / 1000) + 10 * Math.log10(bandwidthHz / 1000);
}

/** Combines levels in dB as powers. */
export function sumDb(levels: number[]): number {
  const power = levels.reduce((total, level) => total + 10 ** (level / 10), 0);
  return power > 0 ? 10 * Math.log10(power) : -Infinity;
}

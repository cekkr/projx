// The simulated venue: terrain, the DJ booth's PA, speaker phones, a floor reference device,
// reflecting surfaces (echo sources), noise sources, air, and the calibration probe. Plain data, so
// the server can send it to the dashboard and tests can build small variants.

import { DEFAULT_BAND_LIMITED, DEFAULT_BOOTH_LINK, type NetworkSpec } from '../transport/delivery.ts';
import type { Structure } from './structures.ts';
import type { TerrainSpec } from './terrain.ts';

export type DeviceKind = 'pa' | 'phone' | 'reference';

/**
 * How a loudspeaker radiates: omnidirectional while its wavelength is large against the radiating
 * size (k·a ≪ 1), narrowing towards ((1 + cos θ)/2)^order above it. θ is the angle from its axis.
 * With `verticalOrder` the pattern has two apertures (a horn's 90° × 40°, a column's 120° × 20°): the
 * horizontal and vertical angles off the axis narrow it separately (see world/speakers.ts).
 */
export interface Directivity {
  /** Effective radiating radius (driver, horn or baffle), metres; the horizontal size with two apertures. */
  radiusM: number;
  /** Order of the high-frequency pattern: amplitude ((1 + cos θ)/2)^order (1 cardioid, 2 horn-like). */
  order: number;
  /** Lowest level the pattern reaches (rear leakage through and around the box), dB. */
  floorDb: number;
  /** Order of the vertical pattern; absent: one rotationally symmetric pattern of `order`. */
  verticalOrder?: number;
  /** Vertical radiating size (half a column's height), metres; `radiusM` when absent. */
  verticalRadiusM?: number;
  /** Nominal −6 dB coverage the orders were derived from, degrees (for display; see coverageDirectivity). */
  coverage?: { horizontalDeg: number; verticalDeg: number };
}

/**
 * A loudspeaker a phone plays through instead of its own, over Bluetooth. The OS routes all of the
 * app's audio to it, calibration signals included, through the codec's low-pass and the link's
 * latency. The phone's microphone stays with the phone.
 */
export interface ExternalSpeaker {
  /** `bluetooth`: over a radio link and its codec. `wired`: an aux cable or a USB audio interface into an
   *  active speaker (a few milliseconds, no codec). Either way the OS knows the route is external. */
  kind: 'bluetooth' | 'wired';
  name: string;
  /** Speaker model from world/speakers.ts, when the scene built it from the catalogue. */
  model?: string;
  /** Position relative to the phone, metres, and height above the ground. */
  dx: number;
  dy: number;
  above: number;
  /** Axis direction, degrees clockwise from north, and its elevation above the horizon. */
  facingDeg: number;
  tiltDeg: number;
  /** Latency the link adds to the phone's own output latency (codec, buffers, radio), seconds. */
  latencyS: number;
  /** The codec's low-pass: nothing above this reaches the loudspeaker, Hz (SBC often about 16 kHz).
   *  Absent on a wired route. */
  codecCutHz?: number;
  speaker: { lowCutHz: number; highCutHz: number; drive: number };
  directivity?: Directivity;
  /** Music level at 1 m on axis at full volume, dB SPL. */
  programLevelDb: number;
  /** Calibration signal level at 1 m on axis, dB SPL (before the codec's low-pass). */
  probeLevelDb: number;
}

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
  /** Direction the loudspeaker's axis faces, degrees clockwise from north. */
  facingDeg: number;
  /**
   * Elevation of the loudspeaker's axis above the horizon, degrees: 0 horizontal (default), 90 facing
   * straight up (a phone lying on a table), −90 facing down.
   */
  tiltDeg?: number;
  /** Radiation pattern; by default the PA's horns, or a phone-sized box (see propagation.ts). */
  directivity?: Directivity;
  /** When set, the device plays through this loudspeaker instead of its own. */
  external?: ExternalSpeaker;
  /** Horizontal velocity while it calibrates (a phone carried by a dancer), m/s. Truth only. */
  velocity?: { x: number; y: number };
  /** Use the moving cabin reference for this device's debug phone audition. */
  audition?: 'moving-car';
  /** Probe level: RMS sound pressure level in the probe band at 1 m on axis, dB SPL. */
  probeLevelDb: number;
  /** Music level: overall SPL at 1 m on axis at full volume, dB SPL. */
  programLevelDb: number;
  /** True distance from this device's loudspeaker to its own microphone, metres. */
  selfDistanceM: number;
  /**
   * True output latency: from a scheduled frame to sound leaving the phone's own loudspeaker, seconds.
   * An external speaker adds its link's latency.
   */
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
  /** Bluetooth is off on this phone (it cannot join the mesh of docs/PROTOCOL.md §10.4). Default on. */
  bluetooth?: boolean;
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

/** Probe presets for offline acoustic simulation. */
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
  /**
   * Whether a microphone searches reading rates for announces when it or a sounding device reports
   * moving (from its accelerometer), so that Doppler does not hide them (calibration/detect.ts).
   */
  dopplerSearch: boolean;
  /**
   * Standard deviation of the velocity a moving device shares (from GNSS Doppler), m/s. Microphones
   * predict each path's growth rate from it and search reading rates only around that prediction.
   */
  velocitySigmaMps: number;
  /** The fastest closing or opening speed the rate search covers without a shared velocity, m/s. */
  maxSpeedMps: number;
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
  air: {
    temperatureC: number;
    humidityPercent: number;
    /** Optional horizontal air velocity at z = 0 in scene coordinates, metres per second. */
    windMps?: { x: number; y: number };
    /** Linear change in horizontal air velocity per metre of elevation (s⁻¹). */
    windShearPerS?: { x: number; y: number };
  };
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
   * How long the DJ set may wait, seconds: its window's maximum (PROTOCOL §10.7). 0 is a DJ set the mixer
   * drives directly, which plays at once (window {0, 0}). With a look-ahead the planner makes it wait as
   * long as its nearest speakers' delivery needs, so the DJ zone plays instead of standing silent.
   */
  paLookaheadS: number;
  /** Announces: coded near-ultrasonic signals that identify each device, emitted in this many shared
   *  time slots (see calibration/announce.ts). Devices use their probe level. */
  announce: { slots: number };
  /**
   * Calibration signal: one probe per device in its own slot, or coded announces in shared slots.
   * `oracle` renders nothing: observations are the true first arrivals plus the errors the rendered
   * modes measure (calibration/oracle.ts), so venues with a hundred phones plan in milliseconds.
   */
  calibrationMode: 'probe' | 'announce' | 'oracle';
  /** Program delivery to the phones (docs/PROTOCOL.md §10): cells, Bluetooth, and the starting mode. */
  network: NetworkSpec;
  /**
   * A large venue's cost: a phone's loudspeaker (its own, or the guest's loudspeaker it plays through) is
   * left out of a listening point when even its loudest possible copy there (`loudestPossibleDb`) stays
   * under the ambient noise (`audibleFloorDb`), where nobody can hear it. A loud guest's loudspeaker
   * still counts as far as it carries. Absent: every phone counts everywhere.
   */
  skipInaudiblePhones?: boolean;
  estimator: EstimatorAssumptions;
  seed: number;
}

export const LISTENER_HEIGHT_M = 1.7;

/**
 * Simulations start with clock sync as good as a quiet LAN gives (0.3 × the scene's residuals, at
 * most ±0.42 ms on the hill). At the scene's own ±1.4 ms (scale 1) the planner cannot verify any
 * one-way PA measurement to its 1 ms tolerance, and aligns nothing with the PA.
 */
export const DEFAULT_CLOCK_SYNC_SCALE = 0.3;

/** Scales every device's clock-sync residual and the uncertainty it reports, in place. */
export function scaleClockSync(scene: Scene, scale: number): Scene {
  for (const device of scene.devices) {
    device.syncErrorS *= scale;
    device.clockUncertaintyS *= scale;
  }
  return scene;
}

/** A speaker phone with varied but deterministic properties (latency, sync, loudspeaker) by `index`. */
export function phone(id: string, name: string, x: number, y: number, index: number, facingDeg = 0, tiltDeg = 90): Device {
  // Varied but deterministic device properties: Bluetooth-like latencies on some phones.
  const latencies = [0.045, 0.21, 0.06, 0.18, 0.05, 0.24, 0.07, 0.19, 0.055, 0.23];
  const selfDistances = [0.09, 0.12, 0.08, 0.14, 0.1, 0.11, 0.13, 0.09, 0.12, 0.1];
  const syncErrorsMs = [0.4, -0.7, 1.1, -0.3, 0.8, -1.2, 0.2, 0.9, -0.6, 1.4];
  // Small loudspeakers: no bass, varied treble (some barely reach the announce band), some distortion.
  const highCuts = [20_000, 18_500, 21_000, 17_000, 19_500, 20_500, 18_000, 21_500, 19_000, 16_500];
  const drives = [0.6, 1.0, 0.4, 1.2, 0.8, 0.5, 1.1, 0.7, 0.9, 1.3];
  return {
    id, name, kind: 'phone', x, y, above: 1.4, facingDeg, tiltDeg,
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
  // Where each phone is and where its loudspeaker points (azimuth, elevation): held towards the dance
  // floor, lying face up on a table or the grass (90°), tilted down a slope, aimed at the rock face.
  const phones: Array<[string, string, number, number, number, number]> = [
    ['p1', 'Floor left', -18, 8, 114, 20],
    ['p2', 'Floor right', 20, 12, 0, 90],
    ['p3', 'Bar', -45, -30, 0, 90],
    ['p4', 'Hill slope', 55, 35, 237, -10],
    ['p5', 'Hilltop', 95, 55, 0, 90],
    ['p6', 'Behind the hill', 150, 85, 250, 15],
    ['p7', 'Under the rock face', -40, 72, 10, 0],
    ['p8', 'Meadow', -95, 30, 0, 90],
    ['p9', 'Far meadow', -165, -20, 80, 10],
    ['p10', 'Parking', 60, -95, 0, 90],
  ];
  // Two phones play through Bluetooth speakers: one on the bar with a wide-band codec, one on the
  // meadow with SBC, whose low-pass removes the near-ultrasonic announce band.
  const external: Record<string, ExternalSpeaker> = {
    p3: {
      kind: 'bluetooth', name: 'Bar speaker (AAC)', dx: 1.5, dy: 1.2, above: 1.1, facingDeg: 55, tiltDeg: 0,
      latencyS: 0.17, codecCutHz: 20_000, speaker: { lowCutHz: 70, highCutHz: 18_000, drive: 0.5 },
      programLevelDb: 96, probeLevelDb: 80,
    },
    p8: {
      kind: 'bluetooth', name: 'Picnic speaker (SBC)', dx: -2, dy: 1.5, above: 0.4, facingDeg: 100, tiltDeg: 0,
      latencyS: 0.22, codecCutHz: 16_000, speaker: { lowCutHz: 60, highCutHz: 16_500, drive: 0.7 },
      programLevelDb: 98, probeLevelDb: 82,
    },
  };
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
        // Held face up by a dancer; it only listens, apart from its announces.
        ...phone('ref', 'Floor reference', 0, 0, 0),
        kind: 'reference',
        outputLatencyS: 0.04,
        syncErrorS: 0.0003,
        clockUncertaintyS: 0.0004,
      },
      ...phones.map(([id, name, x, y, facing, tilt], index) => {
        const device = phone(id, name, x, y, index + 1, facing, tilt);
        const speaker = external[id];
        // A phone on Bluetooth has an ordinary phone output latency; the link adds its own.
        return speaker ? { ...device, outputLatencyS: 0.05, external: speaker } : device;
      }),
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
    // The DJ set waits for its nearest speakers' delivery, up to 0.3 s (PROTOCOL §10.7).
    paLookaheadS: 0.3,
    announce: { slots: 3 },
    calibrationMode: 'announce',
    // The hill's party runs on the venue Wi-Fi through the DJ app's LAN helper; §10 delivery is off by
    // default ('ideal'), so the §7–§9 findings stand as measured. One cell covers it for the other modes.
    network: defaultNetwork('ideal', [
      {
        id: 'hill-cell', name: 'Village mast', x: -150, y: -140, capacityMbps: 150, baseLatencyS: 0.035, rangeM: 1_500,
        backgroundLoad: 0.55, rushes: [{ startS: 50, durationS: 15, load: 0.4 }],
      },
    ]),
    estimator: {
      temperatureC: 20, phoneSelfDistanceM: 0.1, paSelfDistanceM: 3.5, detector: 'matched', gpsSigmaM: 4, altitudeSigmaM: 1.5,
      dopplerSearch: true, velocitySigmaMps: 0.1, maxSpeedMps: 1.5,
    },
    seed: 20260925,
  };
}

/**
 * The §10 delivery defaults: 20 ms Opus frames at 128 kbit/s, a 3 s budget, phones' bounds covering
 * 99.5 % of 30 s of measured frames, then 60 s of play. Bluetooth in a crowd: 20 m (30 m from the DJ
 * laptop), four links each, 25 ms a hop, 700 kbit/s of air time per radio.
 */
export function defaultNetwork(mode: NetworkSpec['mode'], cells: NetworkSpec['cells']): NetworkSpec {
  return {
    mode, transport: 'tcp', frameS: 0.02, bitrateKbps: 128, encodeS: 0.0265, decodeS: 0.005, uplinkS: 0.025, marginS: 0.02,
    boundQuantile: 0.995, maxDelayS: 3, cells,
    dropouts: { perMinute: 0.4, minS: 0.5, maxS: 2.5 },
    bluetooth: { rangeM: 20, hostRangeM: 30, degree: 4, hopS: 0.025, hopJitterS: 0.015, lossPerHop: 0.05, repairAfterS: 0.06, seedHops: 3, capacityKbps: 700 },
    measureS: 30, playS: 60,
    booth: DEFAULT_BOOTH_LINK, bandLimited: DEFAULT_BAND_LIMITED,
  };
}

/** Band level at `frequencyHz` over `bandwidthHz` for a spectrum given at 1 kHz (1 kHz band) with a slope. */
export function bandLevelDb(levelAt1k: number, slopeDbPerOctave: number, frequencyHz: number, bandwidthHz: number): number {
  return levelAt1k + slopeDbPerOctave * Math.log2(frequencyHz / 1000) + 10 * Math.log10(bandwidthHz / 1000);
}

/** A critical band's width as a share of its centre frequency (about a third of an octave). */
const CRITICAL_BAND = 0.23;

/**
 * The quietest copy of the program a listener can hear at `frequencyHz`, dB SPL: the scene's ambient
 * noise in a critical band there. A copy under it is masked by the night itself.
 */
export function audibleFloorDb(scene: Pick<Scene, 'ambient'>, frequencyHz: number): number {
  return bandLevelDb(scene.ambient.levelDb, scene.ambient.slopeDbPerOctave, frequencyHz, CRITICAL_BAND * frequencyHz);
}

/** Combines levels in dB as powers. */
export function sumDb(levels: number[]): number {
  const power = levels.reduce((total, level) => total + 10 ** (level / 10), 0);
  return power > 0 ? 10 * Math.log10(power) : -Infinity;
}

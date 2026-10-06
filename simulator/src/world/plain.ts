// A party scattered over a plain (`--scene plain`): the DJ set at the centre, modest monitors sounding all
// around (the reference point of propagation, not the loudest speaker), and 500 speakers scattered at
// random within 1 km of it: a small dance floor at the stage, and everyone else
// alone, in pairs or in threes over open farmland with low swells, a farmstead and a barn. 220 of the
// phones play through guests' loudspeakers of every kind (world/speakers.ts), each at its owner's volume,
// and the phones themselves are turned up or down by their owners too, so the plain has every power and
// every volume at once. It is the venue for level regulation (PROTOCOL §9.4 step 10, P2P §19–§23): who is
// louder than the party needs, per band, and how far each speaker's sound should carry. Calibration is
// the oracle (per band, with band levels); delivery is Bluetooth offload over datagrams through two masts.

import { gaussian, hashSeed, mulberry32 } from './random.ts';
import { defaultNetwork, phone, PROBES, type Device, type Scene } from './scene.ts';
import { coverageDirectivity, externalSpeaker, PROBE_BELOW_PROGRAM_DB, type SpeakerModelId } from './speakers.ts';
import type { Structure } from './structures.ts';

/** Speakers in the party (every phone plays, through its own loudspeaker or a guest's). */
export const PLAIN_PHONES = 500;
/** Phones that play through a guest's loudspeaker (drawn by kind below). */
export const PLAIN_GUEST_SPEAKERS = 220;
/** No speaker is farther than this from the stage, metres. */
export const PLAIN_RANGE_M = 1_000;
/** Phones on the dance floor, within `FLOOR_RADIUS_M` of the stage (no guests' loudspeakers there). */
const DANCE_FLOOR = 30;
const FLOOR_RADIUS_M = 35;
/** Scattered groups start this far from the stage. */
const SCATTER_FROM_M = 60;

/** How often each kind is brought: many small speakers, fewer big ones. */
const SPEAKER_MIX: ReadonlyArray<readonly [SpeakerModelId, number]> = [
  ['bt-mini', 60], ['bt-360', 50], ['bt-party', 55], ['pa-top', 18], ['column', 17], ['subwoofer', 20],
];

function building(id: string, name: string, x: number, y: number, w: number, d: number, h: number, timber: boolean): Structure {
  const footprint = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => ({ x: x + (u! * w) / 2, y: y + (v! * d) / 2 }));
  return timber
    ? { id, name, kind: 'building', height: h, surfaceDensityKgM2: 40, reflectionDb: -4, footprint }
    : { id, name, kind: 'building', height: h, surfaceDensityKgM2: 400, reflectionDb: -2, footprint };
}

export function plainScene(): Scene {
  const seed = 20261002;
  const random = mulberry32(hashSeed('plain', seed));
  const normal = gaussian(random);
  const devices: Device[] = [
    {
      // The DJ set: no powerful rig, just the DJ's booth monitors back to back (100 dB, quieter than a
      // boombox at full and far under a guest's PA top), sounding all around, 60° high. It is the party's
      // reference point of propagation (the zero-latency source every delay is planned from), not its
      // loudest speaker: the guests' speakers carry the dance floor's edge and the plain.
      id: 'pa', name: 'DJ set', kind: 'pa', x: 0, y: 0, above: 2.5, facingDeg: 0, tiltDeg: 0,
      probeLevelDb: 84, programLevelDb: 100, selfDistanceM: 2, outputLatencyS: 0.012,
      clockOffsetS: 0, clockDriftPpm: 0, syncErrorS: 0, clockUncertaintyS: 0,
      mic: { dx: 0, dy: 2, above: 1.2 },
      speaker: { lowCutHz: 45, highCutHz: 20_000, drive: 0.4 },
      directivity: coverageDirectivity(360, 60, 0.12, -20),
      micHighCutHz: 19_000,
    },
    { ...phone('ref', 'Floor reference', 0, 20, 0), kind: 'reference', outputLatencyS: 0.04, syncErrorS: 0.0003, clockUncertaintyS: 0.0004 },
  ];

  // Groups: the dance floor's around the stage, then everyone else uniformly over the disc in ones,
  // twos and threes (a uniform scatter needs no reach check: 470 phones over π km² are far denser than
  // the 400 m reach).
  const groups: Array<{ name: string; x: number; y: number; size: number }> = [];
  let floor = DANCE_FLOOR;
  while (floor > 0) {
    const angle = 2 * Math.PI * random();
    const r = FLOOR_RADIUS_M * Math.sqrt(random());
    const size = Math.min(floor, 1 + Math.floor(random() * 3));
    groups.push({ name: 'Dance floor', x: r * Math.cos(angle), y: r * Math.sin(angle), size });
    floor -= size;
  }
  let scattered = PLAIN_PHONES - DANCE_FLOOR;
  while (scattered > 0) {
    const angle = 2 * Math.PI * random();
    // Uniform over the annulus from SCATTER_FROM_M to the edge.
    const r = Math.sqrt(SCATTER_FROM_M ** 2 + ((PLAIN_RANGE_M - 5) ** 2 - SCATTER_FROM_M ** 2) * random());
    const draw = random();
    const size = Math.min(scattered, draw < 0.45 ? 1 : draw < 0.8 ? 2 : 3);
    groups.push({ name: 'Plain', x: r * Math.cos(angle), y: r * Math.sin(angle), size });
    scattered -= size;
  }
  const spots = groups.flatMap((group) => Array.from({ length: group.size }, () => ({
    name: group.name,
    x: Math.round((group.x + 1.2 * normal()) * 10) / 10,
    y: Math.round((group.y + 1.2 * normal()) * 10) / 10,
  })));
  // Who brought a loudspeaker: drawn at random among the phones off the dance floor, by kind.
  const kinds = SPEAKER_MIX.flatMap(([model, count]) => Array.from({ length: count }, () => model));
  if (kinds.length !== PLAIN_GUEST_SPEAKERS) throw new Error('plain: speaker mix does not add up');
  const candidates = spots.map((spot, k) => ({ spot, k })).filter(({ spot }) => spot.name !== 'Dance floor').map(({ k }) => k);
  const withSpeaker = new Map<number, SpeakerModelId>();
  for (const model of kinds) {
    let pick = candidates[Math.floor(random() * candidates.length)]!;
    while (withSpeaker.has(pick)) pick = candidates[Math.floor(random() * candidates.length)]!;
    withSpeaker.set(pick, model);
  }

  const named = new Map<string, number>();
  spots.forEach(({ name, x, y }, k) => {
    const index = k + 1;
    const count = (named.get(name) ?? 0) + 1;
    named.set(name, count);
    if (Math.hypot(x, y) > PLAIN_RANGE_M) throw new Error(`plain: ${x}, ${y} outside the party`);
    // Held towards the stage, or lying face up; its owner's volume, 0 to 9 dB under full.
    const towardsStage = (Math.atan2(-x, -y) * 180) / Math.PI;
    const faceUp = random() < 0.3;
    const base = phone(`n${index}`, `${name} ${count}`, x, y, index, Math.round((towardsStage + 360) % 360), faceUp ? 90 : Math.round(10 * random()));
    const volumeDb = -3 * Math.floor(4 * random());
    const device: Device = { ...base, programLevelDb: base.programLevelDb + volumeDb, probeLevelDb: base.probeLevelDb + volumeDb };
    if (random() < 0.08) device.bluetooth = false;
    const model = withSpeaker.get(k);
    if (!model) {
      devices.push(device);
      return;
    }
    // Beside its phone, aimed a third towards the stage, a third away, a third across, at its owner's
    // volume (0 to 12 dB under full); the phone's microphone stays with the phone.
    const side = 2 * Math.PI * random();
    const aim = random();
    const away = { x: x || 1, y: y || 1 };
    const direction = aim < 1 / 3 ? { x: -away.x, y: -away.y } : aim < 2 / 3 ? away : { x: -away.y, y: away.x };
    const external = externalSpeaker(model, {
      dx: 1.5 * Math.cos(side), dy: 1.5 * Math.sin(side), above: model === 'pa-top' ? 2.4 : model === 'column' ? 1.2 : 0.6,
      aim: direction, volumeDb: -Math.round(12 * random()),
    });
    // The phone's own volume no longer matters: it plays through the guest's loudspeaker.
    devices.push({ ...device, programLevelDb: base.programLevelDb, probeLevelDb: base.programLevelDb - PROBE_BELOW_PROGRAM_DB, outputLatencyS: external.kind === 'wired' ? 0.02 : 0.05, external });
  });

  return {
    terrain: {
      bounds: { minX: -1_150, maxX: 1_150, minY: -1_150, maxY: 1_150 },
      base: 0,
      slopeX: 0.001,
      slopeY: 0.0005,
      // Low swells in the farmland: a few metres, hundreds of metres wide.
      hills: [
        { x: 520, y: 340, height: 6, radius: 260 },
        { x: -480, y: -420, height: 5, radius: 300 },
        { x: -150, y: 700, height: 4, radius: 220 },
        { x: 650, y: -600, height: 7, radius: 240 },
      ],
      flowResistivityKPa: 200,
    },
    devices,
    reflectors: [],
    structures: [
      building('stage', 'Stage', 0, -10, 12, 6, 4, true),
      building('farm', 'Farmhouse', -560, 380, 14, 10, 8, false),
      building('barn', 'Barn', -600, 340, 30, 14, 10, true),
      building('shed', 'Machine shed', -520, 330, 18, 9, 6, true),
    ],
    noise: [
      { id: 'crowd', name: 'Dance floor crowd', x: 0, y: 12, levelDb: 82, slopeDbPerOctave: -8 },
    ],
    parties: [],
    listeningPoint: { x: 0, y: 20 },
    air: { temperatureC: 18, humidityPercent: 60 },
    // An open plain on a summer night.
    ambient: { levelDb: 40, slopeDbPerOctave: -6 },
    musicDuringCalibration: true,
    programCancellationDb: 25,
    probe: PROBES.ultrasonic!,
    sampleRate: 48_000,
    micSensitivityDbfs: -26,
    micSelfNoiseDb: 30,
    reachMeters: 400,
    // The DJ set waits for its nearest speakers' delivery, up to 0.3 s (PROTOCOL §10.7).
    paLookaheadS: 0.3,
    announce: { slots: 3 },
    calibrationMode: 'oracle',
    network: { ...defaultNetwork('offload', [
      {
        id: 'stage-mast', name: 'Stage mast', x: 90, y: -60, capacityMbps: 200, baseLatencyS: 0.035, rangeM: 1_300,
        backgroundLoad: 0.7, rushes: [{ startS: 45, durationS: 20, load: 0.12 }],
      },
      {
        id: 'farm-mast', name: 'Farm mast', x: -640, y: 300, capacityMbps: 120, baseLatencyS: 0.04, rangeM: 1_300,
        backgroundLoad: 0.55, rushes: [],
      },
    ]), transport: 'datagram' },
    // A phone's loudspeaker is left out where even its loudest copy stays under the night's noise; a
    // guest's PA top or subwoofer still counts across the party.
    skipInaudiblePhones: true,
    estimator: {
      temperatureC: 18, phoneSelfDistanceM: 0.1, paSelfDistanceM: 2, detector: 'matched', gpsSigmaM: 4, altitudeSigmaM: 1.5,
      dopplerSearch: true, velocitySigmaMps: 0.1, maxSpeedMps: 1.5,
    },
    seed,
  };
}

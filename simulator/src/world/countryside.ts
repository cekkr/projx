// A party over 1.5 km of countryside (`--scene countryside`): the DJ set in the middle of the map, a
// ring of PA stacks sounding all around it, rolling farmland with a ridge, a wood-topped hill and a
// knoll, two hamlets of stone houses and a farm, and 400 devices: the PA, a floor reference, a dance
// floor around the DJ, and 398 phones scattered at random out to 1.5 km, alone, in pairs or in small
// groups of friends, with a few crowds (a camp, a bar, the hamlets). Two hundred of them play through
// guests' loudspeakers of every kind over Bluetooth or a cable, drawn, placed, aimed and turned up at
// random (world/speakers.ts); their microphones stay with the phones. It is the venue
// of the relay field (P2P §57) in every direction at once: the PA's wavefront takes 4.4 s to reach the
// edge. Calibration is the oracle for phone pairs and guests' loudspeakers, and every phone's microphone
// times the PA from a rendered capture of the program (calibration/capture.ts); delivery is Bluetooth
// offload over datagrams through three masts.

import { gaussian, hashSeed, mulberry32 } from './random.ts';
import { defaultNetwork, phone, PROBES, type Device, type Scene } from './scene.ts';
import { coverageDirectivity, externalSpeaker, type SpeakerModelId } from './speakers.ts';
import type { Structure } from './structures.ts';

/** A crowd around a centre: groups of friends within `radius`. */
interface Crowd {
  name: string;
  count: number;
  x: number;
  y: number;
  radius: number;
}

/** The dance floor around the DJ, and the few places where people gather; everyone else is scattered. */
const CROWDS: readonly Crowd[] = [
  { name: 'Dance floor', count: 40, x: 0, y: 0, radius: 50 },
  { name: 'Bar', count: 16, x: -170, y: -120, radius: 35 },
  { name: 'Camp', count: 28, x: 520, y: -430, radius: 70 },
  { name: 'Upper hamlet', count: 20, x: 760, y: 820, radius: 75 },
  { name: 'Lower hamlet', count: 20, x: -900, y: -520, radius: 75 },
];
/** Phones scattered over the whole party ground, in groups of one to three. */
const SCATTERED = 274;

export const COUNTRYSIDE_PHONES = CROWDS.reduce((total, crowd) => total + crowd.count, 0) + SCATTERED;
/** Guests' loudspeakers, each played by one phone outside the dance floor (drawn by kind below). */
export const COUNTRYSIDE_SPEAKERS = 200;
/** The party's extent: no device is farther than this from the DJ, metres. */
export const COUNTRYSIDE_RANGE_M = 1_500;
/** No group is placed farther than this from the ones already placed (the scene's reach is 500 m). */
const MAX_GAP_M = 420;
/** The dance floor keeps its guests' loudspeakers off: the PA covers it. */
const QUIET_RADIUS_M = 90;

/** How often each kind is brought: many small speakers, a few big ones. */
const SPEAKER_MIX: ReadonlyArray<readonly [SpeakerModelId, number]> = [
  ['bt-mini', 56], ['bt-360', 44], ['bt-party', 50], ['pa-top', 16], ['column', 16], ['subwoofer', 18],
];

/** A house of stone (7 m, 10 × 8 m), a barn of timber, rotated by `turnDeg` around its centre. */
function house(id: string, name: string, x: number, y: number, turnDeg: number, size: { w: number; d: number; h: number } = { w: 10, d: 8, h: 7 }, timber = false): Structure {
  const rad = (turnDeg * Math.PI) / 180;
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => {
    const dx = (u! * size.w) / 2;
    const dy = (v! * size.d) / 2;
    return { x: Math.round((x + dx * Math.cos(rad) - dy * Math.sin(rad)) * 10) / 10, y: Math.round((y + dx * Math.sin(rad) + dy * Math.cos(rad)) * 10) / 10 };
  });
  return timber
    ? { id, name, kind: 'building', height: size.h, surfaceDensityKgM2: 40, reflectionDb: -4, footprint: corners }
    : { id, name, kind: 'building', height: size.h, surfaceDensityKgM2: 400, reflectionDb: -2, footprint: corners };
}

function hamlet(prefix: string, name: string, cx: number, cy: number, seed: number): Structure[] {
  const random = mulberry32(hashSeed(prefix, seed));
  return Array.from({ length: 8 }, (_, k) => {
    const angle = (2 * Math.PI * k) / 8 + random() * 0.5;
    const r = 35 + 30 * random();
    return house(`${prefix}${k + 1}`, `${name} house ${k + 1}`, cx + r * Math.cos(angle), cy + r * Math.sin(angle), Math.round(random() * 90));
  });
}

export function countrysideScene(): Scene {
  const seed = 20260929;
  const random = mulberry32(hashSeed('countryside', seed));
  const normal = gaussian(random);
  const devices: Device[] = [
    {
      // Four stacks around the booth, back to back: one source sounding all around, 60° high.
      id: 'pa', name: 'Centre stage PA', kind: 'pa', x: 0, y: 0, above: 6, facingDeg: 0, tiltDeg: 0,
      probeLevelDb: 108, programLevelDb: 124, selfDistanceM: 3.5, outputLatencyS: 0.012,
      clockOffsetS: 0, clockDriftPpm: 0, syncErrorS: 0, clockUncertaintyS: 0,
      mic: { dx: 0, dy: 3, above: 1.2 },
      speaker: { lowCutHz: 30, highCutHz: 22_000, drive: 0.3 },
      directivity: coverageDirectivity(360, 60, 0.3, -25),
      micHighCutHz: 19_000,
    },
    { ...phone('ref', 'Floor reference', 0, 25, 0), kind: 'reference', outputLatencyS: 0.04, syncErrorS: 0.0003, clockUncertaintyS: 0.0004 },
  ];

  // Group centres: the scattered ones first, each within MAX_GAP_M of one already placed from the DJ
  // outwards (so the §8 reach rule joins everyone), then the crowds' groups around their centres.
  const placed: Array<{ x: number; y: number }> = [{ x: 0, y: 0 }];
  const groups: Array<{ name: string; x: number; y: number; size: number }> = [];
  let scattered = SCATTERED;
  while (scattered > 0) {
    // Uniform over the disc: most of the ground is far from the DJ.
    const angle = 2 * Math.PI * random();
    const r = (COUNTRYSIDE_RANGE_M - 20) * Math.sqrt(random());
    const x = r * Math.cos(angle);
    const y = r * Math.sin(angle);
    if (r < 120 || !placed.some((other) => Math.hypot(other.x - x, other.y - y) <= MAX_GAP_M)) continue;
    const size = Math.min(scattered, random() < 0.5 ? 1 : random() < 0.7 ? 2 : 3);
    groups.push({ name: 'Field', x, y, size });
    placed.push({ x, y });
    scattered -= size;
  }
  for (const crowd of CROWDS) {
    let left = crowd.count;
    while (left > 0) {
      const angle = 2 * Math.PI * random();
      const r = crowd.radius * Math.sqrt(random());
      const size = Math.min(left, 1 + Math.floor(random() * 4));
      groups.push({ name: crowd.name, x: crowd.x + r * Math.cos(angle), y: crowd.y + r * Math.sin(angle), size });
      left -= size;
    }
  }
  // Every group must be reachable from the DJ in hops under the reach (a hamlet no one bridges to would
  // never join): checked here, so a new seed or layout cannot silently strand a crowd.
  const reached = new Set<number>();
  const frontier = [{ x: 0, y: 0 }];
  while (frontier.length > 0) {
    const from = frontier.pop()!;
    groups.forEach((group, index) => {
      if (!reached.has(index) && Math.hypot(group.x - from.x, group.y - from.y) <= MAX_GAP_M + 60) {
        reached.add(index);
        frontier.push(group);
      }
    });
  }
  if (reached.size !== groups.length) throw new Error(`countryside: ${groups.length - reached.size} groups out of reach`);

  // Every phone's place: around its group's centre, within a couple of metres of its friends.
  const spots = groups.flatMap((group) => Array.from({ length: group.size }, () => ({
    name: group.name,
    x: Math.round((group.x + 1.2 * normal()) * 10) / 10,
    y: Math.round((group.y + 1.2 * normal()) * 10) / 10,
  })));
  // Who brought a loudspeaker: drawn at random among the phones off the dance floor, by kind.
  const kinds = SPEAKER_MIX.flatMap(([model, count]) => Array.from({ length: count }, () => model));
  const candidates = spots.map((spot, k) => ({ spot, k })).filter(({ spot }) => Math.hypot(spot.x, spot.y) > QUIET_RADIUS_M).map(({ k }) => k);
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
    if (Math.hypot(x, y) > COUNTRYSIDE_RANGE_M) throw new Error(`countryside: ${x}, ${y} outside the party`);
    // Held towards the DJ, or lying face up.
    const towardsStage = (Math.atan2(-x, -y) * 180) / Math.PI;
    const faceUp = random() < 0.3;
    const device = phone(`c${index}`, `${name} ${count}`, x, y, index, Math.round((towardsStage + 360) % 360), faceUp ? 90 : Math.round(10 * random()));
    if (random() < 0.08) device.bluetooth = false;
    const model = withSpeaker.get(k);
    if (!model) {
      devices.push(device);
      return;
    }
    // Beside its phone, aimed anywhere (a third towards the DJ, a third away, a third across), a few
    // dB under full volume; the phone's microphone stays with the phone.
    const side = 2 * Math.PI * random();
    const aim = random();
    const away = { x: x || 1, y: y || 1 };
    const direction = aim < 1 / 3 ? { x: -away.x, y: -away.y } : aim < 2 / 3 ? away : { x: -away.y, y: away.x };
    const external = externalSpeaker(model, {
      dx: 1.5 * Math.cos(side), dy: 1.5 * Math.sin(side), above: model === 'pa-top' ? 2.4 : model === 'column' ? 1.2 : 0.6,
      aim: direction, volumeDb: -Math.round(8 * random()),
    });
    devices.push({ ...device, outputLatencyS: external.kind === 'wired' ? 0.02 : 0.05, external });
  });

  return {
    terrain: {
      bounds: { minX: -1_700, maxX: 1_700, minY: -1_700, maxY: 1_700 },
      base: 0,
      slopeX: 0.002,
      slopeY: -0.0015,
      hills: [
        // A ridge north-east of the stage: the PA's sound goes over it to the upper hamlet's fields.
        { x: 420, y: 520, height: 22, radius: 160 },
        { x: 250, y: 700, height: 18, radius: 150 },
        // A wood-topped hill to the west, and a knoll south of the camp.
        { x: -800, y: 250, height: 35, radius: 230 },
        { x: 300, y: -800, height: 14, radius: 140 },
        // Low rises on the edges.
        { x: -1_200, y: 1_150, height: 25, radius: 300 },
        { x: 1_250, y: -250, height: 20, radius: 260 },
        { x: -300, y: -1_300, height: 16, radius: 220 },
      ],
      flowResistivityKPa: 200,
    },
    devices,
    reflectors: [],
    structures: [
      {
        id: 'booth', name: 'DJ booth', kind: 'building', height: 3, surfaceDensityKgM2: 60, reflectionDb: -4,
        footprint: [{ x: -4, y: -12 }, { x: 4, y: -12 }, { x: 4, y: -6 }, { x: -4, y: -6 }],
      },
      ...hamlet('uh', 'Upper hamlet', 760, 820, seed),
      ...hamlet('lh', 'Lower hamlet', -900, -520, seed),
      house('farm', 'Farmhouse', -420, 880, 20),
      house('barn', 'Barn', -460, 830, 20, { w: 28, d: 12, h: 9 }, true),
      house('bar', 'Bar tent', -170, -150, 0, { w: 16, d: 8, h: 4 }, true),
    ],
    noise: [
      { id: 'crowd', name: 'Dance floor crowd', x: 0, y: 10, levelDb: 84, slopeDbPerOctave: -8 },
      { id: 'bar', name: 'Bar generator', x: -190, y: -160, levelDb: 80, slopeDbPerOctave: -6 },
    ],
    parties: [],
    listeningPoint: { x: 0, y: 25 },
    air: { temperatureC: 16, humidityPercent: 65 },
    // A quiet rural night.
    ambient: { levelDb: 38, slopeDbPerOctave: -6 },
    musicDuringCalibration: true,
    programCancellationDb: 25,
    probe: PROBES.ultrasonic!,
    sampleRate: 48_000,
    micSensitivityDbfs: -26,
    micSelfNoiseDb: 30,
    reachMeters: 500,
    // The DJ set waits for its nearest speakers' delivery, up to 0.3 s (PROTOCOL §10.7).
    paLookaheadS: 0.3,
    announce: { slots: 3 },
    calibrationMode: 'oracle',
    network: { ...defaultNetwork('offload', [
      {
        id: 'stage-mast', name: 'Stage mast', x: -120, y: 80, capacityMbps: 200, baseLatencyS: 0.035, rangeM: 1_400,
        backgroundLoad: 0.75, rushes: [{ startS: 45, durationS: 20, load: 0.12 }],
      },
      {
        id: 'hamlet-mast', name: 'Hamlet mast', x: 820, y: 700, capacityMbps: 120, baseLatencyS: 0.04, rangeM: 1_500,
        backgroundLoad: 0.55, rushes: [{ startS: 45, durationS: 20, load: 0.1 }],
      },
      {
        id: 'farm-mast', name: 'Farm mast', x: -850, y: -600, capacityMbps: 100, baseLatencyS: 0.045, rangeM: 1_500,
        backgroundLoad: 0.5, rushes: [],
      },
    ]), transport: 'datagram' },
    // A phone's loudspeaker is left out where even its loudest copy stays under the night's noise; a
    // guest's PA top or subwoofer still counts across the party.
    skipInaudiblePhones: true,
    estimator: {
      temperatureC: 16, phoneSelfDistanceM: 0.1, paSelfDistanceM: 3.5, detector: 'matched', gpsSigmaM: 4, altitudeSigmaM: 1.5,
      dopplerSearch: true, velocitySigmaMps: 0.1, maxSpeedMps: 1.5,
    },
    seed,
  };
}

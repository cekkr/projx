// A party over 3 km of countryside (`--scene countryside`): the stage PA at the south end of a valley
// with hills on both sides, a ridge across it at 1.4 km, two hamlets of stone houses and a farm, and 200
// devices: the PA, a floor reference, and 198 phones in groups of friends out to 3 km, 30 of them playing
// through guests' loudspeakers (world/speakers.ts). It is the venue of the relay field (P2P §57): the PA's
// wavefront would take 8.7 s to reach the far end, beyond any budget, so far groups relay at the plateau
// and the delay over the valley waves instead of growing with the distance. Calibration is the oracle,
// per band (calibration/oracle.ts), and delivery is Bluetooth offload over datagrams through three masts.

import { gaussian, hashSeed, mulberry32 } from './random.ts';
import { defaultNetwork, phone, PROBES, type Device, type Scene } from './scene.ts';
import { externalSpeaker, type SpeakerModelId } from './speakers.ts';
import type { Structure } from './structures.ts';

/** Where the crowd is: groups of friends around a centre, some with a loudspeaker they brought. */
interface CrowdArea {
  name: string;
  /** Phones in the area, including those on a guest's loudspeaker. */
  count: number;
  x: number;
  y: number;
  radius: number;
  /** Guests' loudspeakers in the area, in order; each is played by one of the area's phones. */
  speakers: readonly SpeakerModelId[];
}

/** From the dance floor up the valley; the widest gap between groups is under 460 m (the scene's reach is 500 m). */
const AREAS: readonly CrowdArea[] = [
  { name: 'Dance floor', count: 24, x: 0, y: 40, radius: 30, speakers: [] },
  { name: 'Front field', count: 16, x: -20, y: 175, radius: 60, speakers: ['bt-mini', 'bt-360'] },
  { name: 'Bar', count: 10, x: 170, y: 270, radius: 40, speakers: ['bt-party'] },
  { name: 'Knoll camp', count: 12, x: -270, y: 390, radius: 55, speakers: ['bt-mini', 'bt-party'] },
  { name: 'Meadow path', count: 10, x: 90, y: 580, radius: 70, speakers: ['bt-360'] },
  { name: 'Upper hamlet', count: 16, x: 360, y: 860, radius: 80, speakers: ['bt-party', 'bt-mini', 'column'] },
  { name: 'Riverside', count: 12, x: -130, y: 1_020, radius: 90, speakers: ['bt-360', 'bt-party', 'bt-mini'] },
  { name: 'Ridge top', count: 10, x: 150, y: 1_380, radius: 70, speakers: ['bt-mini'] },
  { name: 'Beyond the ridge', count: 16, x: 0, y: 1_720, radius: 90, speakers: ['pa-top', 'bt-party', 'bt-360'] },
  { name: 'Lower hamlet', count: 16, x: -160, y: 2_150, radius: 80, speakers: ['bt-party', 'column', 'bt-mini'] },
  { name: 'North camp', count: 20, x: 260, y: 2_460, radius: 100, speakers: ['bt-party', 'bt-360', 'bt-mini', 'subwoofer'] },
  { name: 'Lake shore', count: 18, x: -340, y: 2_760, radius: 90, speakers: ['bt-party', 'bt-360', 'bt-mini'] },
  { name: 'Far end', count: 18, x: 110, y: 3_000, radius: 80, speakers: ['pa-top', 'bt-party', 'bt-mini', 'bt-360'] },
];

export const COUNTRYSIDE_PHONES = AREAS.reduce((total, area) => total + area.count, 0);
export const COUNTRYSIDE_SPEAKERS = AREAS.reduce((total, area) => total + area.speakers.length, 0);
/** The party's extent: the far end is about this far from the PA, metres. */
export const COUNTRYSIDE_RANGE_M = 3_000;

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
  const seed = 20260928;
  const random = mulberry32(hashSeed('countryside', seed));
  const normal = gaussian(random);
  const devices: Device[] = [
    {
      id: 'pa', name: 'Valley stage PA', kind: 'pa', x: 0, y: 0, above: 6, facingDeg: 0,
      probeLevelDb: 108, programLevelDb: 124, selfDistanceM: 3.5, outputLatencyS: 0.012,
      clockOffsetS: 0, clockDriftPpm: 0, syncErrorS: 0, clockUncertaintyS: 0,
      mic: { dx: 0, dy: 3, above: 1.2 },
      speaker: { lowCutHz: 30, highCutHz: 22_000, drive: 0.3 },
      micHighCutHz: 19_000,
    },
    { ...phone('ref', 'Floor reference', 0, 40, 0), kind: 'reference', outputLatencyS: 0.04, syncErrorS: 0.0003, clockUncertaintyS: 0.0004 },
  ];
  let index = 0;
  for (const area of AREAS) {
    let placed = 0;
    let speakers = 0;
    while (placed < area.count) {
      // A group of friends: 1–4 phones within a couple of metres of each other.
      const angle = 2 * Math.PI * random();
      const r = area.radius * Math.sqrt(random());
      const cx = area.x + r * Math.cos(angle);
      const cy = area.y + r * Math.sin(angle);
      const size = Math.min(area.count - placed, 1 + Math.floor(random() * 4));
      for (let k = 0; k < size; k++) {
        index++;
        placed++;
        const x = Math.round((cx + 1.2 * normal()) * 10) / 10;
        const y = Math.round((cy + 1.2 * normal()) * 10) / 10;
        const towardsStage = (Math.atan2(-x, -y) * 180) / Math.PI;
        const faceUp = random() < 0.3;
        const device = phone(`c${index}`, `${area.name} ${placed}`, x, y, index,
          Math.round((towardsStage + 360) % 360), faceUp ? 90 : Math.round(10 * random()));
        if (random() < 0.08) device.bluetooth = false;
        // The first phone of a group may play through the loudspeaker a guest brought: aimed at the
        // group's centre of the area (away from the stage half the time), on a Bluetooth link or a cable.
        const model = k === 0 && speakers < area.speakers.length ? area.speakers[speakers] : undefined;
        if (model) {
          speakers++;
          const away = random() < 0.5;
          const aim = away ? { x: x - 0, y: y - 0 } : { x: area.x - x || 1, y: area.y - y || 1 };
          const external = externalSpeaker(model, {
            dx: 1.5 * Math.cos(angle), dy: 1.5 * Math.sin(angle), above: model === 'pa-top' ? 2.4 : model === 'column' ? 1.2 : 0.6,
            aim, volumeDb: -Math.round(6 * random()),
          });
          devices.push({ ...device, outputLatencyS: external.kind === 'wired' ? 0.02 : 0.05, external });
        } else {
          devices.push(device);
        }
      }
    }
  }

  return {
    terrain: {
      bounds: { minX: -1_400, maxX: 1_400, minY: -400, maxY: 3_300 },
      base: 0,
      slopeX: 0,
      // The valley rises gently north, 13 m over 3 km.
      slopeY: 0.0045,
      hills: [
        // The valley's sides.
        { x: -950, y: 1_200, height: 55, radius: 380 },
        { x: 900, y: 700, height: 40, radius: 300 },
        { x: 950, y: 2_300, height: 45, radius: 340 },
        { x: -900, y: 2_700, height: 40, radius: 300 },
        // A ridge across the valley north of the riverside: the PA's sound goes over it.
        { x: 120, y: 1_400, height: 24, radius: 200 },
        { x: -250, y: 1_450, height: 18, radius: 170 },
        // A hill between the hamlets, and a knoll by the stage.
        { x: 300, y: 1_950, height: 20, radius: 160 },
        { x: -260, y: 330, height: 7, radius: 70 },
      ],
      flowResistivityKPa: 200,
    },
    devices,
    reflectors: [],
    structures: [
      {
        id: 'stage', name: 'Stage', kind: 'building', height: 12, surfaceDensityKgM2: 60, reflectionDb: -4,
        footprint: [{ x: -22, y: -18 }, { x: 22, y: -18 }, { x: 22, y: -6 }, { x: -22, y: -6 }],
      },
      ...hamlet('uh', 'Upper hamlet', 360, 860, seed),
      ...hamlet('lh', 'Lower hamlet', -160, 2_150, seed),
      house('farm', 'Farmhouse', -560, 520, 20),
      house('barn', 'Barn', -600, 470, 20, { w: 28, d: 12, h: 9 }, true),
    ],
    noise: [
      { id: 'crowd', name: 'Dance floor crowd', x: 0, y: 45, levelDb: 84, slopeDbPerOctave: -8 },
      { id: 'bar', name: 'Bar generators', x: 190, y: 300, levelDb: 80, slopeDbPerOctave: -6 },
    ],
    parties: [],
    listeningPoint: { x: 0, y: 40 },
    air: { temperatureC: 16, humidityPercent: 65 },
    // A quiet rural night.
    ambient: { levelDb: 38, slopeDbPerOctave: -6 },
    musicDuringCalibration: true,
    programCancellationDb: 25,
    probe: PROBES.ultrasonic!,
    sampleRate: 48_000,
    micSensitivityDbfs: -26,
    micSelfNoiseDb: 30,
    // Groups up the valley are hundreds of metres apart; a guest's loudspeaker carries that far.
    reachMeters: 500,
    paLookaheadS: 0,
    announce: { slots: 3 },
    calibrationMode: 'oracle',
    network: { ...defaultNetwork('offload', [
      {
        id: 'stage-mast', name: 'Stage mast', x: -150, y: 220, capacityMbps: 200, baseLatencyS: 0.035, rangeM: 1_600,
        backgroundLoad: 0.75, rushes: [{ startS: 45, durationS: 20, load: 0.12 }],
      },
      {
        id: 'hamlet-mast', name: 'Hamlet mast', x: 400, y: 1_150, capacityMbps: 120, baseLatencyS: 0.04, rangeM: 1_500,
        backgroundLoad: 0.55, rushes: [{ startS: 45, durationS: 20, load: 0.1 }],
      },
      {
        id: 'lake-mast', name: 'Lake mast', x: -200, y: 2_550, capacityMbps: 100, baseLatencyS: 0.045, rangeM: 1_500,
        backgroundLoad: 0.5, rushes: [],
      },
    ]), transport: 'datagram' },
    // Guests' loudspeakers carry hundreds of metres; phones farther than this from a point are left out.
    phoneAudibleRangeM: 300,
    estimator: {
      temperatureC: 16, phoneSelfDistanceM: 0.1, paSelfDistanceM: 3.5, detector: 'matched', gpsSigmaM: 4, altitudeSigmaM: 1.5,
      dopplerSearch: true, velocitySigmaMps: 0.1, maxSpeedMps: 1.5,
    },
    seed,
  };
}

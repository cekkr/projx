// A festival: one stage PA and 130 phones spread from the dance floor to a camping ground 750 m away,
// with a parking lot beyond the 3 s delay budget (docs/PROTOCOL.md §10). It exercises the delivery
// model (two crowded cells, a Bluetooth mesh) and the planner at scale. Calibration is the oracle
// (calibration/oracle.ts): rendering 130 microphones is too slow to be useful here.

import { gaussian, hashSeed, mulberry32 } from './random.ts';
import { defaultNetwork, phone, PROBES, type Device, type Scene } from './scene.ts';

/** Where the crowd is: groups of friends (2–4 phones within a couple of metres) around a centre. */
interface CrowdArea {
  name: string;
  count: number;
  x: number;
  y: number;
  /** Radius of the area, metres. */
  radius: number;
}

const AREAS: readonly CrowdArea[] = [
  { name: 'Dance floor', count: 28, x: 0, y: 36, radius: 28 },
  { name: 'Backstage', count: 6, x: 0, y: -40, radius: 14 },
  { name: 'Front field', count: 16, x: -30, y: 130, radius: 50 },
  { name: 'Side field', count: 12, x: 90, y: 170, radius: 45 },
  { name: 'Food court', count: 10, x: -130, y: 220, radius: 30 },
  { name: 'Bar', count: 8, x: 30, y: 260, radius: 35 },
  { name: 'North camping', count: 14, x: 20, y: 380, radius: 60 },
  { name: 'West camping', count: 10, x: -120, y: 440, radius: 45 },
  { name: 'Far camping', count: 10, x: 70, y: 540, radius: 55 },
  { name: 'Edge camping', count: 6, x: 120, y: 660, radius: 40 },
  { name: 'Path to parking', count: 6, x: 250, y: 900, radius: 60 },
  { name: 'Parking', count: 4, x: 360, y: 1_080, radius: 12 },
];

export const FESTIVAL_PHONES = AREAS.reduce((total, area) => total + area.count, 0);
/** Largest gap between a group of friends and the rest of the crowd, metres (under the 100 m reach). */
const CROWD_GAP_M = 85;

export function festivalScene(): Scene {
  const seed = 20260926;
  const random = mulberry32(hashSeed('festival', seed));
  const normal = gaussian(random);
  const devices: Device[] = [
    {
      id: 'pa', name: 'Main stage PA', kind: 'pa', x: 0, y: 0, above: 6, facingDeg: 0,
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
    while (placed < area.count) {
      // A group of friends: 1–4 phones within a couple of metres of each other.
      const angle = 2 * Math.PI * random();
      const r = area.radius * Math.sqrt(random());
      let cx = area.x + r * Math.cos(angle);
      let cy = area.y + r * Math.sin(angle);
      // The crowd is continuous: a group stands within CROWD_GAP_M of someone already there, so the
      // whole festival is in the party's reach (docs/PROTOCOL.md §8).
      const nearest = devices.reduce((best, device) => {
        const d = Math.hypot(device.x - cx, device.y - cy);
        return d < best.d ? { d, device } : best;
      }, { d: Infinity, device: devices[0]! });
      if (nearest.d > CROWD_GAP_M) {
        cx = nearest.device.x + ((cx - nearest.device.x) * CROWD_GAP_M) / nearest.d;
        cy = nearest.device.y + ((cy - nearest.device.y) * CROWD_GAP_M) / nearest.d;
      }
      const size = Math.min(area.count - placed, 1 + Math.floor(random() * 4));
      for (let k = 0; k < size; k++) {
        index++;
        placed++;
        const x = Math.round((cx + 1.2 * normal()) * 10) / 10;
        const y = Math.round((cy + 1.2 * normal()) * 10) / 10;
        // Held towards the stage, or lying face up.
        const towardsStage = (Math.atan2(-x, -y) * 180) / Math.PI;
        const faceUp = random() < 0.3;
        const device = phone(`f${index}`, `${area.name} ${placed}`, x, y, index,
          Math.round((towardsStage + 360) % 360), faceUp ? 90 : Math.round(10 * random()));
        if (random() < 0.08) device.bluetooth = false;
        devices.push(device);
      }
    }
  }

  return {
    terrain: {
      bounds: { minX: -500, maxX: 500, minY: -150, maxY: 1_100 },
      base: 0,
      slopeX: 0.002,
      slopeY: 0.006,
      hills: [
        { x: -260, y: 700, height: 9, radius: 140 },
        { x: 320, y: 420, height: 6, radius: 110 },
      ],
    },
    devices,
    reflectors: [],
    structures: [
      {
        id: 'stage', name: 'Stage', kind: 'building', height: 12, surfaceDensityKgM2: 60, reflectionDb: -4,
        footprint: [{ x: -22, y: -18 }, { x: 22, y: -18 }, { x: 22, y: -6 }, { x: -22, y: -6 }],
      },
      {
        id: 'food-tent', name: 'Food tent', kind: 'building', height: 5, surfaceDensityKgM2: 1.5, reflectionDb: -6,
        footprint: [{ x: -225, y: 255 }, { x: -195, y: 255 }, { x: -195, y: 275 }, { x: -225, y: 275 }],
      },
    ],
    noise: [
      { id: 'crowd', name: 'Crowd', x: 0, y: 45, levelDb: 84, slopeDbPerOctave: -8 },
      { id: 'generators', name: 'Food court generators', x: -185, y: 300, levelDb: 82, slopeDbPerOctave: -6 },
    ],
    parties: [],
    listeningPoint: { x: 0, y: 40 },
    air: { temperatureC: 20, humidityPercent: 55 },
    ambient: { levelDb: 42, slopeDbPerOctave: -6 },
    musicDuringCalibration: true,
    programCancellationDb: 25,
    probe: PROBES.ultrasonic!,
    sampleRate: 48_000,
    micSensitivityDbfs: -26,
    micSelfNoiseDb: 30,
    reachMeters: 100,
    // The DJ hears the PA with no delay: the live zone (§10.2).
    // The DJ set waits for its nearest speakers' delivery, up to 0.3 s (PROTOCOL §10.7).
    paLookaheadS: 0.3,
    announce: { slots: 3 },
    calibrationMode: 'oracle',
    // The design §10 recommends: Bluetooth offload, and frames as datagrams. The helper's WebSocket
    // fan-out (TCP) is what exists today; the dashboard compares both.
    network: { ...defaultNetwork('offload', [
      {
        // The festival's mast, shared with everyone filming the stage. The drop sends everyone to it.
        id: 'stage-mast', name: 'Stage mast', x: -150, y: 220, capacityMbps: 200, baseLatencyS: 0.035, rangeM: 1_100,
        backgroundLoad: 0.8, rushes: [{ startS: 45, durationS: 20, load: 0.12 }],
      },
      {
        id: 'camping-mast', name: 'Camping mast', x: 120, y: 820, capacityMbps: 150, baseLatencyS: 0.04, rangeM: 1_000,
        backgroundLoad: 0.6, rushes: [{ startS: 45, durationS: 20, load: 0.15 }],
      },
    ]), transport: 'datagram' },
    // A phone's loudspeaker is left out where even its loudest copy stays under the night's noise; a
    // guest's PA top or subwoofer still counts across the party.
    skipInaudiblePhones: true,
    estimator: {
      temperatureC: 20, phoneSelfDistanceM: 0.1, paSelfDistanceM: 3.5, detector: 'matched', gpsSigmaM: 4, altitudeSigmaM: 1.5,
      dopplerSearch: true, velocitySigmaMps: 0.1, maxSpeedMps: 1.5,
    },
    seed,
  };
}

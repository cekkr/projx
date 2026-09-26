// A garden party where guests brought their own loudspeakers (`--scene garden`): the DJ's PA, and
// phones playing through every model of world/speakers.ts, of different power and aperture, aimed
// with the flow of the PA's sound, across it, against it, and up. It tests what calibration, the
// output check, and the §9 planner make of speakers that are not phones, and where each one helps or
// echoes. Rendered calibration (coded announces), like the hill; a flat lawn with one barn.

import { defaultNetwork, hillScene, phone, type Device, type Scene } from './scene.ts';
import { externalSpeaker, type Placement, type SpeakerModelId } from './speakers.ts';

interface Guest {
  id: string;
  name: string;
  x: number;
  y: number;
  /** The phone's own loudspeaker axis (it lies face up unless held). */
  facingDeg?: number;
  tiltDeg?: number;
  speaker?: { model: SpeakerModelId } & Placement;
}

/** Where the PA stands (it faces north, over the lawn). */
export const GARDEN_PA = { x: 0, y: -20 } as const;

const GUESTS: readonly Guest[] = [
  { id: 'g1', name: 'Dance floor phone', x: -12, y: 8, facingDeg: 160, tiltDeg: 20 },
  { id: 'g2', name: 'Table mini', x: 22, y: 14, speaker: { model: 'bt-mini', dx: 1, dy: 0.5, above: 0.9, aim: { x: -1, y: -0.2 } } },
  { id: 'g3', name: 'Picnic 360°', x: -38, y: 42, speaker: { model: 'bt-360', dx: -1.5, dy: 0, above: 0.3, aim: 0 } },
  // Two boomboxes: one aimed with the PA's flow (away from it), one turned back towards the stage.
  { id: 'g4', name: 'Boombox with the flow', x: -8, y: 62, speaker: { model: 'bt-party', dx: 1.5, dy: 0, above: 0.5, aim: { x: 0, y: 1 } } },
  { id: 'g5', name: 'Boombox facing the stage', x: 45, y: 58, speaker: { model: 'bt-party', dx: 0, dy: -1.5, above: 0.5, aim: { x: GARDEN_PA.x - 45, y: GARDEN_PA.y - 56.5 } } },
  // A delay stack for the back lawn: a PA top on a stand and a subwoofer, each on its own phone's cable.
  { id: 'g6', name: 'Back lawn PA top', x: -2, y: 112, speaker: { model: 'pa-top', dx: 1, dy: 3, above: 2.4, aim: { x: 0, y: 1 }, tiltDeg: -5 } },
  { id: 'g7', name: 'Back lawn sub', x: 4, y: 112, speaker: { model: 'subwoofer', dx: 0, dy: 3, above: 0.4, aim: { x: 0, y: 1 } } },
  // A column on the terrace fills the east side, facing west across the lawn.
  { id: 'g8', name: 'Terrace column', x: 75, y: 85, speaker: { model: 'column', dx: -1, dy: 0, above: 1.2, aim: { x: -1, y: 0.3 } } },
  { id: 'g9', name: 'Mini face up on the grass', x: -80, y: 15, speaker: { model: 'bt-mini', dx: 0.8, dy: 0.4, above: 0.05, aim: 0, tiltDeg: 90 } },
  { id: 'g10', name: 'Lone phone by the hedge', x: -60, y: 100, facingDeg: 30, tiltDeg: 0 },
];

export function gardenScene(): Scene {
  const hill = hillScene();
  const pa = hill.devices.find((device) => device.kind === 'pa')!;
  const devices: Device[] = [
    { ...pa, name: 'Garden PA', x: GARDEN_PA.x, y: GARDEN_PA.y, facingDeg: 0 },
    { ...hill.devices.find((device) => device.kind === 'reference')!, x: 0, y: 0 },
    ...GUESTS.map((guest, index) => {
      const device = phone(guest.id, guest.name, guest.x, guest.y, index + 1, guest.facingDeg ?? 0, guest.tiltDeg ?? 90);
      if (!guest.speaker) return device;
      const { model, ...placement } = guest.speaker;
      const external = externalSpeaker(model, placement);
      // The phone's own output latency: an ordinary one over Bluetooth, a USB interface's on a cable.
      return { ...device, outputLatencyS: external.kind === 'wired' ? 0.02 : 0.05, external };
    }),
  ];
  return {
    ...hill,
    terrain: {
      bounds: { minX: -150, maxX: 150, minY: -80, maxY: 180 },
      base: 0,
      slopeX: 0,
      slopeY: 0.004,
      hills: [],
    },
    devices,
    reflectors: [
      { id: 'barn', name: 'Barn', x1: 130, y1: 30, x2: 130, y2: 130, bottom: -1, top: 8, reflectionDb: -3 },
    ],
    structures: [],
    noise: [
      { id: 'crowd', name: 'Crowd', x: 0, y: 6, levelDb: 78, slopeDbPerOctave: -8 },
      { id: 'generator', name: 'Generator', x: -40, y: -50, levelDb: 84, slopeDbPerOctave: -6 },
    ],
    parties: [],
    listeningPoint: { x: 0, y: 0 },
    // The DJ app as it is: the mixer drives the PA, which plays at once (docs/PROTOCOL.md §10.1).
    paLookaheadS: 0,
    network: defaultNetwork('ideal', [
      {
        id: 'garden-cell', name: 'Village mast', x: -140, y: -70, capacityMbps: 150, baseLatencyS: 0.035, rangeM: 1_500,
        backgroundLoad: 0.5, rushes: [],
      },
    ]),
    seed: 20260927,
  };
}

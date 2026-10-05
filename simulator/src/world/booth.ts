// A small party next to the DJ booth (`--scene booth`): the PA, the DJ laptop, a floor reference, and
// four phones within 50 m, placed so the laptop's Bluetooth seed reaches them one, two, and three hops
// away (docs/PROTOCOL.md §10.4). It is the scene to drive with the phone apps' debug link, two iOS and
// two Android, and watch the Bluetooth mesh carry the program between them. The Bluetooth exchange is
// the delivery model's (transport/delivery.ts), not the phones' radios: neither app has a Bluetooth
// stack yet. Rendered calibration (coded announces) on flat grass; the DJ app's PA plays at once, so
// every phone here is in the live zone.

import { defaultNetwork, hillScene, phone, type Device, type Scene } from './scene.ts';

/** Where the PA stands (facing north); the DJ laptop is 3 m in front of it. */
export const BOOTH_PA = { x: 0, y: -10 } as const;

/**
 * The phones, and the hop the laptop's seed reaches each at: the laptop's radio reaches 30 m and a
 * phone's 20 m, so `b3` hears the laptop only through `b2`, and `b4` only through `b3`.
 */
export const BOOTH_PHONES: ReadonlyArray<{ id: string; name: string; x: number; y: number; facingDeg: number; tiltDeg: number; hops: number }> = [
  { id: 'b1', name: 'Booth left', x: -4, y: 6, facingDeg: 160, tiltDeg: 15, hops: 1 },
  { id: 'b2', name: 'Booth right', x: 5, y: 14, facingDeg: 200, tiltDeg: 10, hops: 1 },
  { id: 'b3', name: 'Floor middle', x: -2, y: 30, facingDeg: 0, tiltDeg: 90, hops: 2 },
  { id: 'b4', name: 'Floor back', x: 8, y: 44, facingDeg: 190, tiltDeg: 5, hops: 3 },
];

export function boothScene(): Scene {
  const hill = hillScene();
  const pa = hill.devices.find((device) => device.kind === 'pa')!;
  const devices: Device[] = [
    { ...pa, name: 'Booth PA', x: BOOTH_PA.x, y: BOOTH_PA.y, facingDeg: 0 },
    { ...hill.devices.find((device) => device.kind === 'reference')!, x: 0, y: 20 },
    ...BOOTH_PHONES.map((entry, index) => phone(entry.id, entry.name, entry.x, entry.y, index + 1, entry.facingDeg, entry.tiltDeg)),
  ];
  return {
    ...hill,
    terrain: {
      bounds: { minX: -60, maxX: 60, minY: -30, maxY: 70 },
      base: 0,
      slopeX: 0,
      slopeY: 0.004,
      hills: [],
    },
    devices,
    reflectors: [],
    structures: [],
    noise: [
      { id: 'crowd', name: 'Crowd', x: 0, y: 20, levelDb: 78, slopeDbPerOctave: -8 },
    ],
    parties: [],
    listeningPoint: { x: 0, y: 20 },
    // The DJ app with the mixer driving the PA, which plays at once (docs/PROTOCOL.md §10.1), and no booth
    // link or band-limited program: the Bluetooth chain alone.
    paLookaheadS: 0,
    // Bluetooth repair and the laptop's seed on top of the internet stream, which the helper's fan-out
    // sends as datagrams (§10.4); one busy mast with a rush, so repair has something to repair.
    network: { ...defaultNetwork('hybrid', [
      {
        id: 'booth-cell', name: 'Village mast', x: -250, y: 150, capacityMbps: 150, baseLatencyS: 0.035, rangeM: 1_500,
        backgroundLoad: 0.7, rushes: [{ startS: 40, durationS: 15, load: 0.28 }],
      },
    ]), transport: 'datagram', booth: null, bandLimited: null },
    seed: 20260928,
  };
}

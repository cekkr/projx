// CHANNEL_EXPERIMENTS.md: what the channel field (docs/PROTOCOL.md §11, P2P §60) gives listeners. The real
// planner runs in process on the seeded scenes with a stereo or surround host, and the plans are judged with
// the simulator's propagation, band gains and true positions, which the planner never sees. Compared with
// every phone playing the downmix, a split of the party by side, and neighbours alternating channels.
// Pure and deterministic.

import { channelImage, downmix, facing, type ChannelLayout, type ChannelMix, type HostSides } from 'projx-node-helper/spatial';
import { oracleCalibration } from '../calibration/oracle.ts';
import { measureSides, stereoStage, trueSides, type StereoStage } from '../party/channels.ts';
import { planInProcess, type InProcessPlan } from '../transport/compare.ts';
import { arrivalsAt, PROGRAM_FREQUENCY_HZ, type Playback } from '../world/field.ts';
import { sourceOf } from '../world/propagation.ts';
import { DEFAULT_CLOCK_SYNC_SCALE, LISTENER_HEIGHT_M, scaleClockSync, type Scene } from '../world/scene.ts';
import { onGround, type Vec3 } from '../world/terrain.ts';
import { markdownTable, quantile } from './countryside.ts';
import { plannedPlayback } from './report.ts';

export const CHANNELS_COMMAND = 'npm run experiment:channels -w projx-simulator';
/** Distance between the PA's two stacks, metres. The planner is not told. */
export const STACKS_M = 8;
/** A listener hears a channel layout when the image exceeds this, and a mirrored one below its negative. */
export const HEARD_IMAGE = 0.05;
/** A channel this far under its share of the downmix counts as missing, dB. */
const MISSING_DB = -6;
/** Listeners stand within this of a playing loudspeaker, metres. */
const NEAR_SPEAKER_M = 40;

export interface ChannelField {
  points: number;
  /** Shares of the listeners. */
  heard: number;
  mirrored: number;
  missing: number;
  medianImage: number;
}

export interface ChannelRound {
  stage: StereoStage;
  layout: ChannelLayout;
  plan: InProcessPlan;
  playback: Map<string, Playback>;
}

/** Plans one scene with the given layout, as the helper would. `sides` replaces the times phones are assumed to report. */
export function channelRound(input: Scene, layout: ChannelLayout, sides?: ReadonlyMap<string, HostSides>): ChannelRound {
  const scene = scaleClockSync(input, DEFAULT_CLOCK_SYNC_SCALE);
  const stage = stereoStage(scene, STACKS_M);
  const report = oracleCalibration(scene);
  const phones = scene.devices.filter((device) => device.kind === 'phone').map((device) => device.id);
  const plan = planInProcess(scene, report, phones, scene.network.mode, scene.network.transport, {}, { layout, sides: sides ?? measureSides(stage) });
  const playback = plannedPlayback(scene, report, plan.delays, plan.gains);
  const pa = scene.devices.find((device) => device.kind === 'pa')!;
  const host = playback.get(pa.id)!;
  playback.delete(pa.id);
  for (const { id } of [stage.left, stage.right]) playback.set(id, host);
  return { stage, layout, plan, playback };
}

/** A grid of listeners near the playing loudspeakers, in front of the stage and behind it. */
export function channelListeners({ stage, playback }: ChannelRound, stepM: number): { front: Vec3[]; behind: Vec3[] } {
  const { terrain, devices } = stage.scene;
  const speakers = devices.filter((device) => device.kind === 'phone' && playback.has(device.id)).map(sourceOf);
  const points = { front: [] as Vec3[], behind: [] as Vec3[] };
  for (let y = terrain.bounds.minY + stepM / 2; y < terrain.bounds.maxY; y += stepM) {
    for (let x = terrain.bounds.minX + stepM / 2; x < terrain.bounds.maxX; x += stepM) {
      if (!speakers.some((speaker) => Math.hypot(speaker.x - x, speaker.y - y) <= NEAR_SPEAKER_M)) continue;
      points[stage.place({ x, y }).y >= 0 ? 'front' : 'behind'].push(onGround(terrain, x, y, LISTENER_HEIGHT_M));
    }
  }
  return points;
}

/** What each stack plays: its own side, the centre and LFE halved between them, the surrounds folded in. */
function stackMixes(layout: ChannelLayout): readonly [number[], number[]] {
  if (layout === 'stereo') return [[1, 0], [0, 1]];
  const half = Math.SQRT1_2;
  return [[1, 0, 0.5, 0.5, half, 0], [0, 1, 0.5, 0.5, 0, half]];
}

/** Judges phones playing `mixOf` at every listener, who faces the stage, from the energy that arrives there. */
export function judgeField(round: ChannelRound, points: readonly Vec3[], mixes: ReadonlyArray<(id: string) => readonly number[]>): ChannelField[] {
  const { stage, layout, playback } = round;
  const [left, right] = stackMixes(layout);
  const images = mixes.map((): number[] => []);
  const missing = mixes.map(() => 0);
  for (const point of points) {
    const at = stage.place(point);
    const [fx, fy] = facing(at.x, at.y);
    // Bearings turn into the stage's frame through two points of the plane.
    const origin = stage.place({ x: 0, y: 0 });
    const seen = arrivalsAt(stage.scene, playback, point, PROGRAM_FREQUENCY_HZ, {}).map((arrival) => {
      const bearing = (arrival.azimuthDeg * Math.PI) / 180;
      const to = stage.place({ x: Math.sin(bearing), y: Math.cos(bearing) });
      const [dx, dy] = [to.x - origin.x, to.y - origin.y];
      return { id: arrival.deviceId, energy: 10 ** (arrival.levelDb / 10), right: -fy * dx + fx * dy, front: fx * dx + fy * dy };
    });
    mixes.forEach((mixOf, index) => {
      const { image, weakestDb } = channelImage(layout, seen.map(({ id, ...entry }) => (
        { ...entry, mix: id === stage.left.id ? left : id === stage.right.id ? right : mixOf(id) })));
      images[index]!.push(image);
      if (weakestDb < MISSING_DB) missing[index]!++;
    });
  }
  for (const values of images) values.sort((a, b) => a - b);
  const share = (count: number) => (points.length ? count / points.length : 0);
  return images.map((values, index) => ({
    points: points.length,
    heard: share(values.filter((image) => image > HEARD_IMAGE).length),
    mirrored: share(values.filter((image) => image < -HEARD_IMAGE).length),
    missing: share(missing[index]!),
    medianImage: quantile(values, 0.5),
  }));
}

/** The ways of sharing out the channels that are compared. */
export function channelPlans({ stage, layout, plan }: ChannelRound): Array<readonly [string, (id: string) => readonly number[]]> {
  const neutral = downmix(layout);
  const only = (...channels: number[]) => neutral.map((_, channel) => (channels.includes(channel) ? 1 / channels.length : 0));
  const [left, right] = layout === 'stereo' ? [only(0), only(1)] : [only(0, 4), only(1, 5)];
  const order = new Map(stage.scene.devices.map((device, index) => [device.id, index]));
  const xOf = new Map(stage.scene.devices.map((device) => [device.id, stage.place(sourceOf(device)).x]));
  return [
    ['Every phone plays everything', () => neutral],
    ['Party split by side', (id) => (xOf.get(id)! < 0 ? left : right)],
    ['Neighbours alternate', (id) => (order.get(id)! % 2 === 0 ? left : right)],
    ['Planned', (id) => plan.mixes.get(id)?.gains ?? neutral],
  ];
}

/** How far apart each speaker's right and left channels arrive at its microphone, against the stage's own, ms. */
export function channelSkews({ stage, plan }: ChannelRound): { planned: number[]; without: number[] } {
  const skews = { planned: [] as number[], without: [] as number[] };
  for (const [id, mix] of plan.mixes) {
    const truth = trueSides(stage, stage.scene.devices.find((device) => device.id === id)!);
    if (!truth) continue;
    const stageMs = (truth.rightS - truth.leftS) * 1000;
    skews.without.push(Math.abs(stageMs));
    skews.planned.push(Math.abs((mix.delaysNanos[1]! - mix.delaysNanos[0]!) / 1e6 - stageMs));
  }
  for (const values of Object.values(skews)) values.sort((a, b) => a - b);
  return skews;
}

const percent = (value: number) => `${(value * 100).toFixed(0)} %`;
const leaning = (mixes: Iterable<ChannelMix>, neutral: readonly number[]) => (
  [...mixes].filter((mix) => mix.gains.some((gain, channel) => gain !== neutral[channel])).length);

/** One scene's rows for the field and the timing tables. */
export function channelRows(name: string, input: Scene, layout: ChannelLayout, stepM: number): { field: string[][]; timing: string[] } {
  const round = channelRound(input, layout);
  const plans = channelPlans(round);
  const { front, behind } = channelListeners(round, stepM);
  const inFront = judgeField(round, front, plans.map(([, mixOf]) => mixOf));
  const back = judgeField(round, behind, plans.map(([, mixOf]) => mixOf));
  const skews = channelSkews(round);
  const playing = [...round.plan.delays.keys()].filter((id) => round.stage.scene.devices.some((device) => device.id === id && device.kind === 'phone')).length;
  const label = layout === 'stereo' ? 'Stereo' : 'Surround';
  return {
    field: plans.map(([plan], index) => {
      const field = inFront[index]!;
      return [name, label, plan, `${field.points}`, percent(field.heard), percent(field.mirrored), percent(field.missing), field.medianImage.toFixed(3),
        back[index]!.points ? `${percent(back[index]!.heard)} / ${percent(back[index]!.mirrored)}` : '—'];
    }),
    timing: [name, label, `${playing}`, `${leaning(round.plan.mixes.values(), downmix(layout))}`,
      ...[skews.without, skews.planned].map((values) => `${quantile(values, 0.5).toFixed(2)} / ${quantile(values, 0.95).toFixed(2)}`)],
  };
}

export function channelReport(rows: ReadonlyArray<ReturnType<typeof channelRows>>): string {
  return `# Channel experiments: stereo and surround across the party

Generated by \`${CHANNELS_COMMAND}\`. Do not edit by hand.

The helper's planner shares out a stereo or 5.1 program among the phones ([\`PROTOCOL.md\` §11](../docs/PROTOCOL.md#11-stereo-and-surround--implemented-planner-wire-cores-live-playback-planned)). Here it runs in process on the seeded scenes with the default delivery, and the result is judged with the simulator's propagation, the planned band gains and the true positions, none of which the planner is given.

- **Stage:** the PA is two stacks ${STACKS_M} m apart. Each plays its own side at half the PA's power. The planner has to find the width.
- **Input:** each phone's times from the two stacks, with 60 µs of error per side, more as the music sinks into the noise. Timed from the music itself in the simulator, the two sides come out closer than that ([host sides](HOST_SIDES_EXPERIMENTS.md)). No real phone measures them yet.
- **Listeners:** a grid within ${NEAR_SPEAKER_M} m of a playing phone, each facing the stage. All figures are at 1 kHz.
- **Image:** 1 when every channel comes from exactly its place, 0 in mono, negative when mirrored. It counts as heard above ${HEARD_IMAGE} and mirrored below −${HEARD_IMAGE}. A channel is missing ${-MISSING_DB} dB under its share.

## What listeners hear

${markdownTable(['Scene', 'Program', 'Phones play', 'Listeners in front', 'Image heard', 'Mirrored', 'A channel missing', 'Median image', 'Behind the stage: heard / mirrored'], rows.flatMap((row) => row.field))}

## When each channel arrives

The left stack's sound and the right stack's reach a phone at different times. The table gives how far a phone's own two channels are from that difference, at its microphone.

${markdownTable(['Scene', 'Program', 'Phones playing', 'Leaning to a channel', 'One delay for both, median / p95 (ms)', 'Planned offsets, median / p95 (ms)'], rows.map((row) => row.timing))}

## Limits

- The image is an energy measure of direction. It is not a listening test, and nobody has listened to this field.
- Most of the party hears every channel but no clear image. The image is a budget each row of speakers shares ([P2P §60.2](../docs/P2P_SoundPropagationProtocol.md#602-why-it-is-bounded)), and next to a wide image there is often a mirrored one.
- Listeners behind the stage face it from the other side, so its own left is at their right. A phone's two times cannot tell front from back. Its neighbours settle that where they link it to the rest of the party, and an isolated group is taken to be in front.
- Phones whose two times differ by an uncertain amount get no offsets, which is the tail of the timing table on the plain.
- Precedence is not modelled: a listener whose first arrival is a nearby phone hears more of that phone's lean than these figures say.
`;
}

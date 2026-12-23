// Every festival phone times the stage's two sides from the music (docs/PROTOCOL.md §11.2), and the helper's
// planner shares out the channels from those times. Pure and deterministic for a program.

import { downmix, type HostSides } from 'projx-node-helper/spatial';
import type { Dsp } from 'projx-dsp';
import { ProgramCapture } from '../calibration/capture.ts';
import { hostSides, SIDES_LENGTH, timeSides } from '../calibration/host-sides.ts';
import { coarseLocation } from '../calibration/run.ts';
import { stereoStage, trueSides } from '../party/channels.ts';
import { channelListeners, channelPlans, channelRound, channelSkews, judgeField, STACKS_M, type ChannelField } from '../results/channels.ts';
import { speedOfSound } from '../world/atmosphere.ts';
import { festivalScene } from '../world/festival.ts';
import { DEFAULT_CLOCK_SYNC_SCALE, scaleClockSync, type Device } from '../world/scene.ts';

const RATE = 48_000;
/** Program needed before the measured part, so that late echoes are of the same music, seconds. */
const LEAD_S = 0.5;
/** Program a measurement takes, seconds. */
export const SIDES_PROGRAM_S = LEAD_S + SIDES_LENGTH / RATE + 0.5;

export interface StereoProgram {
  left: Float32Array;
  right: Float32Array;
}

export interface SideMeasurement {
  id: string;
  /** Of the right side's arrival less the left's, µs; null where the phone reports nothing. */
  errorUs: number | null;
  sigmaUs: number | null;
  /** The left side's own arrival on the phone's clock, µs. */
  leftErrorUs: number | null;
  /** The same difference when each channel is correlated on its own. */
  separateErrorUs: number | null;
}

export interface SidesRound {
  /** The two channels' correlation coefficient. */
  similarity: number;
  measurements: SideMeasurement[];
  sides: Map<string, HostSides>;
  /** Phones that also listened to a silent stage and to both stacks playing the downmix, and how many report two sides then. */
  controls: number;
  silentReports: number;
  monoReports: number;
}

export function programSimilarity({ left, right }: StereoProgram): number {
  let [lr, ll, rr] = [0, 0, 0];
  left.forEach((value, index) => {
    lr += value * right[index]!;
    ll += value * value;
    rr += right[index]! ** 2;
  });
  return lr / Math.sqrt(ll * rr);
}

/** Phones (every `every`-th) record the stage alone, each on its own clock, from where its location puts the arrival. */
export function measureStageSides(dsp: Dsp, program: StereoProgram, { every = 1, controlEvery = 3 } = {}): SidesRound {
  const { left, right } = program;
  const mono = left.map((value, index) => (value + right[index]!) / 2);
  const stage = stereoStage(scaleClockSync(festivalScene(), DEFAULT_CLOCK_SYNC_SCALE), STACKS_M);
  const { scene } = stage;
  const captures = {
    stereo: new ProgramCapture(scene, dsp, mono, { channels: new Map([[stage.left.id, left], [stage.right.id, right]]) }),
    mono: new ProgramCapture(scene, dsp, mono),
  };
  const playback = new Map([stage.left, stage.right].map(({ id }) => [id, { delayS: 0, gainDb: 0, timingErrorS: 0 }]));
  const phones = scene.devices.filter((device) => device.kind === 'phone').filter((_, index) => index % every === 0);
  const { gps } = coarseLocation(scene, [stage.left, stage.right, ...phones]);
  const centre = { x: (stage.left.x + stage.right.x) / 2, y: (stage.left.y + stage.right.y) / 2 };
  const c = speedOfSound(scene.estimator.temperatureC);
  const known = { left: left.subarray(LEAD_S * RATE), right: right.subarray(LEAD_S * RATE) };
  // What a channel is correlated against when the other is ignored: something neither resembles.
  const nothing = known.left.map((_, index) => (((index * 7_919) % 1_009) / 1_009 - 0.5) * ((index * 104_729) % 13 < 6 ? 1 : -1));
  const round: SidesRound = { similarity: programSimilarity(program), measurements: [], sides: new Map(), controls: 0, silentReports: 0, monoReports: 0 };

  phones.forEach((phone: Device, index) => {
    const truth = trueSides(stage, phone);
    if (!truth) return;
    const at = gps[index + 2]!;
    const expectedS = Math.hypot(at.x - centre.x, at.y - centre.y) / c;
    const record = (capture: ProgramCapture, playing: typeof playback, tag: string) => (
      capture.render(phone, capture.copiesAt(phone, playing), LEAD_S + expectedS, SIDES_LENGTH, tag));
    const recording = record(captures.stereo, playback, 'sides');
    const sides = hostSides(timeSides(dsp, known.left, known.right, recording), expectedS);
    const differenceS = truth.rightS - truth.leftS;
    const alone = [
      timeSides(dsp, known.left, nothing, recording).left,
      timeSides(dsp, nothing, known.right, recording).right,
    ] as const;
    round.measurements.push({
      id: phone.id,
      errorUs: sides ? (sides.rightNanos - sides.leftNanos) / 1e3 - differenceS * 1e6 : null,
      sigmaUs: sides ? sides.sigmaNanos / 1e3 : null,
      leftErrorUs: sides ? sides.leftNanos / 1e3 - (truth.leftS - phone.syncErrorS) * 1e6 : null,
      separateErrorUs: alone[0] && alone[1] ? (alone[1].offsetS - alone[0].offsetS - differenceS) * 1e6 : null,
    });
    if (sides) round.sides.set(phone.id, sides);
    if (index % controlEvery !== 0) return;
    round.controls++;
    const reports = (samples: Float32Array) => hostSides(timeSides(dsp, known.left, known.right, samples), expectedS) !== undefined;
    if (reports(record(captures.stereo, new Map(), 'sides-silent'))) round.silentReports++;
    if (reports(record(captures.mono, playback, 'sides-mono'))) round.monoReports++;
  });
  return round;
}

export interface SidesField {
  field: ChannelField;
  /** Phones whose plan leans to a channel, and how far their own channels are from the stage's fronts, ms. */
  leaning: number;
  skewsMs: number[];
}

/** The festival planned with `sides` (or the times the experiments assume), and what its listeners hear. */
export function plannedFromSides(sides?: ReadonlyMap<string, HostSides>): SidesField {
  const round = channelRound(festivalScene(), 'stereo', sides);
  const planned = channelPlans(round).find(([name]) => name === 'Planned')![1];
  const neutral = downmix('stereo');
  return {
    field: judgeField(round, channelListeners(round, 12).front, [planned])[0]!,
    leaning: [...round.plan.mixes.values()].filter((mix) => mix.gains.some((gain, channel) => gain !== neutral[channel])).length,
    skewsMs: channelSkews(round).planned,
  };
}

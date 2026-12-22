// The host's two sides and what they give the planner (docs/PROTOCOL.md §11.2). A scene's PA becomes a
// left and a right stack, each phone times both as a stereo program's correlation would, and positions
// convert to the stage's frame so the planned field can be judged against the truth. Pure and seeded.

import type { HostSides } from 'projx-node-helper/spatial';
import { ORACLE_BAND_HZ, PROGRAM_CORRELATION_DB } from '../calibration/oracle.ts';
import { firstArrival } from '../calibration/run.ts';
import { micPosition, propagate, sourceOf } from '../world/propagation.ts';
import { gaussian, hashSeed, mulberry32 } from '../world/random.ts';
import { bandLevelDb, type Device, type Scene } from '../world/scene.ts';

/** Precision of one side's arrival at a good signal-to-noise ratio, as the oracle's PA timing. */
const SIDE_SIGMA_S = 60e-6;
/** Below this the precision falls as 1/SNR (the oracle's rule). */
const PRECISE_SNR_DB = 10;
/** Timed in 800 Hz–2 kHz, where PA and phones are both strong. */
const SIDE_BAND = 3;

export interface StereoStage {
  /** The scene with the PA split into two stacks of half its power. */
  scene: Scene;
  left: Device;
  right: Device;
  /** A place in the stage's frame, metres: x to the audience's right, y away from the stage (< 0 behind it). */
  place(at: { x: number; y: number }): { x: number; y: number };
}

/** Puts the PA's two stacks `widthM` apart, across the direction it faces. */
export function stereoStage(scene: Scene, widthM: number): StereoStage {
  const pa = scene.devices.find((device) => device.kind === 'pa');
  if (!pa) throw new Error('a stereo stage needs a PA');
  const facing = (pa.facingDeg * Math.PI) / 180;
  const away = { x: Math.sin(facing), y: Math.cos(facing) };
  // The audience looks back at the stage, so its right is the stage's left.
  const right = { x: -away.y, y: away.x };
  const stack = (side: -1 | 1): Device => ({
    ...pa, id: `${pa.id}-${side < 0 ? 'left' : 'right'}`,
    x: pa.x + side * right.x * widthM / 2, y: pa.y + side * right.y * widthM / 2,
    programLevelDb: pa.programLevelDb - 10 * Math.log10(2),
  });
  const stacks = [stack(-1), stack(1)] as const;
  return {
    scene: { ...scene, devices: [...stacks, ...scene.devices.filter((device) => device !== pa)] },
    left: stacks[0], right: stacks[1],
    place: (at) => ({
      x: (at.x - pa.x) * right.x + (at.y - pa.y) * right.y,
      y: (at.x - pa.x) * away.x + (at.y - pa.y) * away.y,
    }),
  };
}

/** The true first arrivals of the two stacks at a device's microphone, seconds; undefined where either is silent. */
export function trueSides(stage: StereoStage, device: Device): { leftS: number; rightS: number; levelDb: number } | undefined {
  const at = micPosition(stage.scene, device);
  const hz = ORACLE_BAND_HZ[SIDE_BAND]!;
  const [left, right] = [stage.left, stage.right].map((stack) => firstArrival(propagate(stage.scene, sourceOf(stack), at, hz, {})));
  if (!left || !right) return undefined;
  return { leftS: left.delayS, rightS: right.delayS, levelDb: stage.left.programLevelDb + Math.min(left.gainDb, right.gainDb) };
}

/**
 * What each phone reports as `hostSides`: both arrivals with independent errors that grow as the program
 * sinks into the noise, and its clock error in both. None where a program correlation would not find them.
 */
export function measureSides(stage: StereoStage, sigmaS = SIDE_SIGMA_S): Map<string, HostSides> {
  const { scene } = stage;
  const normal = gaussian(mulberry32(hashSeed('host-sides', scene.seed)));
  const ambient = bandLevelDb(scene.ambient.levelDb, scene.ambient.slopeDbPerOctave, ORACLE_BAND_HZ[SIDE_BAND]!, 1_000);
  const sides = new Map<string, HostSides>();
  for (const device of scene.devices) {
    if (device.kind !== 'phone') continue;
    const truth = trueSides(stage, device);
    const snr = truth ? truth.levelDb - ambient : -Infinity;
    if (!truth || snr < -PROGRAM_CORRELATION_DB) continue;
    const sigma = sigmaS * Math.max(1, 10 ** ((PRECISE_SNR_DB - snr) / 20));
    const nanos = (seconds: number) => Math.max(0, Math.round((seconds - device.syncErrorS + normal() * sigma) * 1e9));
    sides.set(device.id, { leftNanos: nanos(truth.leftS), rightNanos: nanos(truth.rightS), sigmaNanos: Math.round(Math.SQRT2 * sigma * 1e9) });
  }
  return sides;
}

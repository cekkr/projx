// Stereo and surround across the festival (PROTOCOL §11, P2P §60): the helper's planner in process, judged
// with the simulator's propagation, which the planner never sees.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { isChannelMix } from 'projx-node-helper/spatial';
import { oracleCalibration } from '../src/calibration/oracle.ts';
import { measureSides, stereoStage, trueSides } from '../src/party/channels.ts';
import { channelListeners, channelPlans, channelRound, channelRows, channelSkews, judgeField, STACKS_M } from '../src/results/channels.ts';
import { planInProcess } from '../src/transport/compare.ts';
import { festivalScene } from '../src/world/festival.ts';
import { DEFAULT_CLOCK_SYNC_SCALE, scaleClockSync } from '../src/world/scene.ts';

const scene = scaleClockSync(festivalScene(), DEFAULT_CLOCK_SYNC_SCALE);

describe('the stage as two stacks', () => {
  const stage = stereoStage(scene, STACKS_M);

  test('the left stack stands at the left of a listener facing the stage', () => {
    // The festival's PA faces north, so a listener north of it looks south and has east at their left.
    assert.ok(stage.left.x > stage.right.x);
    assert.equal(stage.place(stage.left).x, -STACKS_M / 2);
    assert.equal(stage.place(stage.right).x, STACKS_M / 2);
    assert.ok(stage.place({ x: 0, y: 50 }).y > 0);
  });

  test('phones time both sides, and their clock error is common to both', () => {
    const sides = measureSides(stage);
    assert.ok(sides.size > 100);
    for (const [id, { leftNanos, rightNanos, sigmaNanos }] of sides) {
      const truth = trueSides(stage, stage.scene.devices.find((device) => device.id === id)!)!;
      const error = rightNanos - leftNanos - (truth.rightS - truth.leftS) * 1e9;
      assert.ok(Math.abs(error) < 5 * sigmaNanos, `${id}: ${error} ns`);
    }
    assert.deepEqual(measureSides(stage), sides);
  });
});

describe('the planned channels', () => {
  for (const layout of ['stereo', 'surround'] as const) {
    test(`${layout}: hearing-safe, timing untouched, and nobody loses a channel`, () => {
      const round = channelRound(festivalScene(), layout);
      assert.ok(round.plan.mixes.size > 100);
      for (const mix of round.plan.mixes.values()) assert.ok(isChannelMix(mix.gains));

      const phones = scene.devices.filter((device) => device.kind === 'phone').map((device) => device.id);
      const mono = planInProcess(scene, oracleCalibration(scene), phones, scene.network.mode, scene.network.transport);
      assert.deepEqual(round.plan.delays, mono.delays);
      assert.deepEqual(round.plan.gains, mono.gains);
      assert.equal(mono.mixes.size, 0);

      const { front } = channelListeners(round, 25);
      const [everything, split, , planned] = judgeField(round, front, channelPlans(round).map(([, mixOf]) => mixOf));
      assert.ok(planned!.missing <= 0.01, `missing ${planned!.missing}`);
      assert.ok(planned!.mirrored <= Math.min(0.03, split!.mirrored), `mirrored ${planned!.mirrored}`);
      assert.ok(planned!.heard >= everything!.heard);

      const { planned: skew, without } = channelSkews(round);
      const p95 = (sorted: number[]) => sorted[Math.floor(sorted.length * 0.95)]!;
      assert.ok(p95(skew) < 1 && p95(without) > 5, `${p95(skew)} ms against ${p95(without)} ms`);
    });
  }

  test('CHANNEL_EXPERIMENTS.md is current for the festival', () => {
    const report = readFileSync(new URL('../CHANNEL_EXPERIMENTS.md', import.meta.url), 'utf8');
    const { field, timing } = channelRows('Festival', festivalScene(), 'stereo', 12);
    for (const row of [...field, timing]) assert.ok(report.includes(`| ${row.join(' | ')} |`), 'run npm run experiment:channels -w projx-simulator');
  });
});

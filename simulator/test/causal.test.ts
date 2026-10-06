// The causal field's planner, prototyped (src/party/causal.ts, P2P §59.7).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CalibrationReport, Observation } from '../src/calibration/run.ts';
import { causalPlan, DEFAULT_CAUSAL_OPTIONS, maskingDb } from '../src/party/causal.ts';
import type { Scene } from '../src/world/scene.ts';

test('the masking kernel: copies within 30 ms fuse either way; beyond, an early copy is heard sooner than a late one', () => {
  assert.equal(maskingDb(0), 0);
  assert.equal(maskingDb(0.02), 0);
  assert.equal(maskingDb(-0.02), 0);
  assert.ok(Math.abs(maskingDb(0.1) + 10) < 1e-9);
  assert.ok(Math.abs(maskingDb(0.3) + 20) < 1e-9);
  assert.equal(maskingDb(1), -20);
  assert.equal(maskingDb(-0.05), -20);
  // 50 ms late a copy may stand within a few dB of the main one; 50 ms early it must be 20 dB under.
  assert.ok(maskingDb(0.05) - maskingDb(-0.05) >= 15);
});

/** A host and speakers on a line, `x` metres out, each hearing the others within `hearM` at relevance 0.3, and the host fading with distance (−40 dB 500 m out). */
function line(xs: Record<string, number>, hearM: number) {
  const c = 343;
  const ids = Object.keys(xs);
  const devices = [{ id: 'pa', kind: 'pa' }, ...ids.filter((id) => id !== 'pa').map((id) => ({ id, kind: 'phone' }))];
  const observations: Record<string, Observation[]> = {};
  for (const to of ids) {
    observations[to] = ids.flatMap((from) => {
      const d = Math.abs(xs[from]! - xs[to]!);
      if (from !== to && d > hearM && from !== 'pa') return [];
      return [0, 1, 2, 3, 4, 5].map((band) => ({ emitterId: from, band, method: from === to ? 'self' as const : 'one-way' as const, propagationS: from === to ? 0.0003 : d / c, sigmaS: 1e-4, relevance: from === to ? 1 : from === 'pa' ? Math.min(0.5, (50 / d) ** 2) : 0.3 }));
    });
  }
  const scene = { devices } as unknown as Scene;
  const report = { observations } as unknown as CalibrationReport;
  const neutral = [0, 0, 0, 0, 0, 0];
  const delays = new Map(ids.map((id) => [id, 0]));
  const gains = new Map(ids.filter((id) => id !== 'pa').map((id) => [id, neutral]));
  return { scene, report, delays, gains, windowMinS: new Map<string, number>() };
}

test('speakers play on the flow, compressed against the last copy they hear, never after the first by more than the lead', () => {
  const xs = { pa: 0, a: 100, b: 120, c: 140 };
  const plan = causalPlan(line(xs, 30));
  const { compressionS, leadS } = DEFAULT_CAUSAL_OPTIONS;
  const front = (id: keyof typeof xs) => xs[id] / 343;
  // a hears the PA only: it plays its front, compressed.
  assert.ok(Math.abs(plan.delays.get('a')! - (front('a') - compressionS)) < 1e-9);
  for (const id of ['b', 'c'] as const) {
    const e = plan.delays.get(id)!;
    // Never more than the compression ahead of the PA's own front (the lead cap), never after a copy it hears by more than the lead.
    assert.ok(e >= front(id) - compressionS - 1e-9, `${id} ${e} against the front ${front(id)}`);
    const neighbour = id === 'b' ? 'a' : 'b';
    assert.ok(e <= plan.delays.get(neighbour)! + (xs[id] - xs[neighbour]) / 343 + leadS + 1e-9);
  }
  assert.deepEqual([...plan.states].filter(([, state]) => state === 'flow').map(([id]) => id).sort(), ['a', 'b', 'c']);
});

test('past the budget a horizon steps the clock down, keeping the flow’s shape, within the budget', () => {
  // Speakers 20 m apart out to 1.2 km: the PA's front reaches the last after 3.5 s.
  const xs: Record<string, number> = { pa: 0 };
  for (let k = 1; k <= 60; k++) xs[`s${k}`] = 20 * k;
  const plan = causalPlan(line(xs, 25));
  const { budgetS, resetS } = DEFAULT_CAUSAL_OPTIONS;
  const delays = [...plan.delays].filter(([id]) => id !== 'pa').map(([, delay]) => delay);
  assert.ok(delays.every((delay) => delay >= 0 && delay <= budgetS + 1e-9));
  assert.ok([...plan.states.values()].includes('horizon'));
  // Not one instant: the far speakers' delays still differ.
  const far = [...plan.delays].filter(([id]) => id !== 'pa' && xs[id]! > 600).map(([, delay]) => Math.round(delay * 1000));
  assert.ok(new Set(far).size > far.length / 2, `${far.length} far speakers at ${new Set(far).size} delays`);
  assert.ok(Math.min(...far) >= resetS * 1000 - 1);
});

test('a speaker ahead of the host’s sound where the host is still loud is muted in that band, never the host', () => {
  // b plays early against the PA (its window ends before the PA's front would come), and hears the PA loudly.
  const input = line({ pa: 0, b: 900 }, 30);
  input.report.observations.b = input.report.observations.b!.map((o) => (o.emitterId === 'pa' ? { ...o, relevance: 0.9 } : o));
  const plan = causalPlan(input);
  assert.equal(plan.states.get('b'), 'muted');
  assert.equal(plan.delays.get('pa'), 0);
});

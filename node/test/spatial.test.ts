// Spatial alignment (docs/PROTOCOL.md §9): band controls, transition durations, the delay-graph solver,
// message parsing and acceptance, and the session planner. Vectors shared with the Swift and Kotlin
// cores carry the same values in BandControlsTests / DelayTransitionTests there.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  acceptPlan,
  AcousticPlanner,
  bandControlsViolation,
  bandIndex,
  bandSpreadNanos,
  MAX_OBSERVATIONS,
  minimumTransitionNanos,
  neutralBandControls,
  parseAcousticAck,
  parseAcousticReport,
  parseAcousticStatus,
  parseSpeakerPlan,
  roundHalfAwayFromZero,
  edgeEchoGuard,
  regulateLevels,
  solveDifferenceGraph,
  type AcousticReport,
  type ArrivalObservation,
  type PlannerOptions,
  type SpeakerPlan,
} from '../src/spatial/index.ts';

const MS = 1_000_000;
const ALL_BANDS = [true, true, true, true, true, true];
const controls = (delaysMs: number[], gainsDb: Array<number | null> = [0, 0, 0, 0, 0, 0]) => ({
  gainsDb,
  delaysNanos: delaysMs.map((ms) => ms * MS),
});

describe('bands and band controls', () => {
  test('band edges', () => {
    const cases: Array<[number, number | undefined]> = [
      [39.9, undefined], [40, 0], [119.9, 0], [120, 1], [799.9, 2], [800, 3], [4_999, 4], [5_000, 5], [16_000, 5],
      [16_000.1, undefined], [Number.NaN, undefined],
    ];
    for (const [frequency, band] of cases) {
      assert.equal(bandIndex(frequency), band, String(frequency));
    }
  });

  test('band delay spread applies to every pair of active bands', () => {
    assert.equal(bandControlsViolation(controls([0, 1, 3, 0, 0, 0]), ALL_BANDS, 3 * MS), undefined);
    assert.equal(bandControlsViolation(controls([0, 2, 4, 0, 0, 0]), ALL_BANDS, 3 * MS), 'band_delay');
    assert.equal(bandSpreadNanos(controls([0, 2, 4, 0, 0, 0]), ALL_BANDS), 4 * MS);
    // The device limit never exceeds the 3 ms trial cap.
    assert.equal(bandControlsViolation(controls([0, 0, 4, 0, 0, 0]), ALL_BANDS, 10 * MS), 'band_delay');
    // Without declared support, every band shares the common delay.
    assert.equal(bandControlsViolation(controls([0, 1, 0, 0, 0, 0]), ALL_BANDS, 0), 'band_delay');
  });

  test('band delays: non-negative, zero minimum, zero on inactive bands, chain residuals count', () => {
    assert.equal(bandControlsViolation(controls([1, 2, 1, 1, 1, 1]), ALL_BANDS, 3 * MS), 'band_delay');
    assert.equal(bandControlsViolation(controls([0, -1, 0, 0, 0, 0]), ALL_BANDS, 3 * MS), 'band_delay');
    assert.equal(bandControlsViolation(controls([0, 0, 0, 0, 0, 2], [0, 0, 0, 0, 0, null]), ALL_BANDS, 3 * MS), 'band_delay');
    // A muted band does not count towards the spread, and its gain may be null.
    assert.equal(bandControlsViolation(controls([0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, null]), ALL_BANDS, 0), undefined);
    const residuals = [0, 2 * MS, 0, 0, 0, 0];
    assert.equal(bandControlsViolation(controls([0, 0, 0, 0, 0, 0]), ALL_BANDS, MS, residuals), 'band_delay');
    // Corrections that compensate the residual leave no spread.
    assert.equal(bandControlsViolation(controls([2, 0, 2, 2, 2, 2]), ALL_BANDS, MS, residuals), undefined);
    assert.equal(bandSpreadNanos(controls([2, 0, 2, 2, 2, 2]), ALL_BANDS, residuals), 0);
  });

  test('gains are never positive, never below −24 dB, and null on unsupported bands', () => {
    const supported = [false, true, true, true, true, true];
    assert.equal(bandControlsViolation(controls([0, 0, 0, 0, 0, 0], [null, 0, -24, -3, 0, 0]), supported, 0), undefined);
    assert.equal(bandControlsViolation(controls([0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]), supported, 0), 'unsupported_band');
    for (const gain of [0.1, -24.5, Number.NaN]) {
      assert.equal(bandControlsViolation(controls([0, 0, 0, 0, 0, 0], [null, 0, gain, 0, 0, 0]), supported, 0), 'unsafe_gain', String(gain));
    }
    assert.deepEqual(neutralBandControls(supported), { gainsDb: [null, 0, 0, 0, 0, 0], delaysNanos: [0, 0, 0, 0, 0, 0] });
  });

  test('rounding is half away from zero', () => {
    assert.equal(roundHalfAwayFromZero(2.5), 3);
    assert.equal(roundHalfAwayFromZero(-2.5), -3);
    assert.equal(roundHalfAwayFromZero(0.49999999999999994), 0);
  });
});

describe('transition duration', () => {
  test('rate and acceleration limits', () => {
    // P2P §49.3: 12 ms at 0.1% takes 22.5 s, in either direction.
    assert.equal(minimumTransitionNanos(12 * MS), 22_500_000_000);
    assert.equal(minimumTransitionNanos(-12 * MS), 22_500_000_000);
    // Small changes are limited by acceleration.
    assert.equal(minimumTransitionNanos(3 * MS), 5_885_661_913);
    assert.equal(minimumTransitionNanos(1_000), 107_456_994);
    assert.equal(minimumTransitionNanos(0), 0);
  });
});

describe('solveDifferenceGraph', () => {
  test('inconsistent triangle: least squares, anchored at the latest node (P2P §49.2)', () => {
    const nodes = [{ min: 0 }, { min: 0 }, { min: 0 }];
    const rows = [
      { a: 0, b: 1, target: 40 * MS, weight: 1 },
      { a: 1, b: 2, target: 20 * MS, weight: 1 },
      { a: 0, b: 2, target: 50 * MS, weight: 1 },
    ];
    const { values, components } = solveDifferenceGraph(nodes, rows);
    assert.deepEqual(components.map((component) => component.status), ['solved']);
    assert.ok(Math.abs(values[0]! - 53_333_333.333) < 1, String(values[0]));
    assert.ok(Math.abs(values[1]! - 16_666_666.667) < 1, String(values[1]));
    assert.ok(Math.abs(values[2]!) < 1, String(values[2]));
  });

  test('a fixed node anchors its component; windows are respected by shifting', () => {
    const fixed = solveDifferenceGraph([{ fixed: 5 * MS }, {}], [{ a: 1, b: 0, target: 2 * MS, weight: 1 }]);
    assert.ok(Math.abs(fixed.values[1]! - 7 * MS) < 1);

    // A PA that cannot be delayed ({0, 0}) sets the shift.
    const pa = solveDifferenceGraph([{ min: 0, max: 0 }, { min: 0 }], [{ a: 1, b: 0, target: 15 * MS, weight: 1 }]);
    assert.ok(Math.abs(pa.values[0]!) < 1e-6);
    assert.ok(Math.abs(pa.values[1]! - 15 * MS) < 1);
  });

  test('the first prior anchors the free shift within the windows; isolated nodes keep theirs', () => {
    const nodes = [{ min: 0 }, { min: 0, prior: 30 * MS }, { min: 0, prior: 10 * MS }, { prior: 4 }];
    const rows = [{ a: 1, b: 2, target: 10 * MS, weight: 1 }, { a: 0, b: 1, target: 5 * MS, weight: 1 }];
    const { values, components } = solveDifferenceGraph(nodes, rows);
    assert.ok(Math.abs(values[1]! - 30 * MS) < 1);
    assert.ok(Math.abs(values[2]! - 20 * MS) < 1);
    assert.ok(Math.abs(values[0]! - 35 * MS) < 1);
    assert.equal(values[3], 4);
    assert.deepEqual(components.map((component) => component.status), ['solved', 'isolated']);

    // Keeping node 1 at 30 ms would need node 2 at −10 ms: the shift stops at node 2's bound.
    const bounded = solveDifferenceGraph(nodes.slice(1, 3), [{ a: 0, b: 1, target: 40 * MS, weight: 1 }]);
    assert.ok(Math.abs(bounded.values[0]! - 40 * MS) < 1);
    assert.ok(Math.abs(bounded.values[1]!) < 1);
  });

  test('pinned at the minimum is reported; a narrow window is judged first; targets set the free shift', () => {
    // Node 0 has a 0–3 s window and joined first; node 1 is an undelayable PA. Node 0 must play 10 ms
    // before node 1, below its window: it is the one pinned, however the members are ordered.
    const late = solveDifferenceGraph([{ min: 0, max: 3e9 }, { min: 0, max: 0 }], [{ a: 0, b: 1, target: -10, weight: 1 }]);
    assert.deepEqual(late.values, [0, 0]);
    assert.deepEqual(late.pinnedAtMin, [true, false]);
    const shifted = solveDifferenceGraph([{ target: 105, targetWeight: 1 }, { target: 95, targetWeight: 3 }], [{ a: 0, b: 1, target: 10, weight: 1 }]);
    // Weighted mean of (value − target): (x0 − 105) + 3(x0 − 10 − 95) = 0 → x0 = 105.
    assert.deepEqual(shifted.values, [105, 95]);
    assert.deepEqual(shifted.pinnedAtMin, [false, false]);
  });

  test('a node needing a value below its window is pinned at the bound; impossible fixes are infeasible', () => {
    // Node 1 would need −15 ms relative to the undelayable PA.
    const pinned = solveDifferenceGraph([{ min: 0, max: 0 }, { min: 0 }], [{ a: 1, b: 0, target: -15 * MS, weight: 1 }]);
    assert.equal(pinned.components[0]!.status, 'solved');
    assert.ok(pinned.values[0]! >= -1e-3 && pinned.values[0]! <= 1e-3);
    assert.ok(pinned.values[1]! >= -1e-3);

    const infeasible = solveDifferenceGraph([{ fixed: 5, max: 0 }, {}], [{ a: 1, b: 0, target: 1, weight: 1 }]);
    assert.equal(infeasible.components[0]!.status, 'infeasible');
    assert.ok(Number.isNaN(infeasible.values[1]!));
  });
  test('microphone points are eliminated exactly: the same values as their speaker-to-speaker rows', () => {
    // Speakers 0–2 (windows) heard at points 3 and 4 (no window). Point 3 hears 0 and 1, point 4 hears
    // 0, 1 and 2: minimizing over a point leaves rows w_i·w_j / W between its speakers.
    const nodes = [{ min: 0, max: 3e9 }, { min: 0, max: 3e9 }, { min: 0, max: 3e9 }, {}, {}];
    const rows = [
      { a: 0, b: 3, target: -10 * MS, weight: 1 }, { a: 1, b: 3, target: -30 * MS, weight: 2 },
      { a: 0, b: 4, target: -12 * MS, weight: 3 }, { a: 1, b: 4, target: -31 * MS, weight: 1 }, { a: 2, b: 4, target: -5 * MS, weight: 2 },
    ];
    const withPoints = solveDifferenceGraph(nodes, rows);
    const schur = [
      { a: 0, b: 1, target: 20 * MS, weight: (1 * 2) / 3 },
      { a: 0, b: 1, target: 19 * MS, weight: (3 * 1) / 6 }, { a: 0, b: 2, target: -7 * MS, weight: (3 * 2) / 6 }, { a: 1, b: 2, target: -26 * MS, weight: (1 * 2) / 6 },
    ];
    const direct = solveDifferenceGraph(nodes.slice(0, 3), schur);
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(withPoints.values[k]! - direct.values[k]!) < 1, `${k}: ${withPoints.values[k]} vs ${direct.values[k]}`);
    // A point sits at the weighted mean of what its speakers put there.
    const at3 = (1 * (withPoints.values[0]! + 10 * MS) + 2 * (withPoints.values[1]! + 30 * MS)) / 3;
    assert.ok(Math.abs(withPoints.values[3]! - at3) < 1);
    assert.deepEqual(withPoints.componentOf.slice(0, 5), [0, 0, 0, 0, 0]);
  });

  test('a start guess changes how fast the solve converges, not what it converges to', () => {
    const nodes = [{ min: 0, max: 0 }, { min: 0, max: 40 * MS }, { min: 0, max: 40 * MS }, {}, {}];
    const rows = [
      { a: 0, b: 3, target: -50 * MS, weight: 1 }, { a: 1, b: 3, target: -5 * MS, weight: 1 },
      { a: 1, b: 4, target: -8 * MS, weight: 1 }, { a: 2, b: 4, target: -9 * MS, weight: 4 },
    ];
    const cold = solveDifferenceGraph(nodes, rows);
    const warm = solveDifferenceGraph(nodes, rows, { start: [7e9, -3e9, 12, Number.NaN, 5e8] });
    cold.values.forEach((value, k) => assert.ok(Math.abs(value - warm.values[k]!) < 1, `${k}: ${value} vs ${warm.values[k]}`));
    assert.deepEqual(warm.pinnedAtMin, cold.pinnedAtMin);
  });

});

describe('messages', () => {
  const report = (overrides: Record<string, unknown> = {}) => ({
    delayWindow: { minNanos: 0, maxNanos: 2_000 * MS },
    bands: ALL_BANDS,
    maxBandSpreadNanos: 0,
    observations: [{ peerId: 'a', band: 3, propagationNanos: 58 * MS, sigmaNanos: 50_000, ageNanos: 0, relevance: 1 }],
    ...overrides,
  });

  test('reports: valid fields are copied, unknown fields dropped', () => {
    const parsed = parseAcousticReport({ ...report(), extra: 1, v: 0 });
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value, report());
    // hostInaudible is optional and copied only when true (P2P §57.2).
    assert.deepEqual(parseAcousticReport(report({ hostInaudible: true })), { ok: true, value: report({ hostInaudible: true }) });
    assert.deepEqual(parseAcousticReport(report({ hostInaudible: false })), { ok: true, value: report() });
    // bandLevelDb is optional: six levels in dB SPL or nulls (§9.3), copied as they are.
    const levels = [null, 71.5, 80, 82.25, 79, 0];
    assert.deepEqual(parseAcousticReport(report({ bandLevelDb: levels })), { ok: true, value: report({ bandLevelDb: levels }) });
    // bandLimited is optional: a subset of the bands and an earlier window minimum (§10.7).
    const limited = { delayWindow: { minNanos: 400 * MS, maxNanos: 2_000 * MS }, bandLimited: { bands: [false, true, true, true, false, false], minNanos: 40 * MS } };
    assert.deepEqual(parseAcousticReport(report({ ...limited, bandLimited: { ...limited.bandLimited, extra: 1 } })), { ok: true, value: report(limited) });
  });

  test('reports: invalid fields are rejected', () => {
    const observation = report().observations[0]!;
    const invalid: Array<Record<string, unknown>> = [
      { delayWindow: { minNanos: 5, maxNanos: 4 } },
      { delayWindow: { minNanos: 0, maxNanos: 61_000 * MS } },
      { bands: [true, true] },
      { bands: [1, 1, 1, 1, 1, 1] },
      { maxBandSpreadNanos: 3 * MS + 1 },
      { observations: [{ ...observation, band: 6 }] },
      { observations: [{ ...observation, propagationNanos: 1.5 }] },
      { observations: [{ ...observation, relevance: 2 }] },
      { observations: [{ ...observation, peerId: '' }] },
      { observations: [observation, observation] },
      { observations: Array.from({ length: MAX_OBSERVATIONS + 1 }, (_, band) => ({ ...observation, peerId: `p${band}` })) },
      { hostInaudible: 'yes' },
      { bandLevelDb: [80, 80, 80] },
      { bandLevelDb: [80, 80, 80, 80, 80, 161] },
      { bandLevelDb: [80, 80, 80, 80, 80, -1] },
      { bandLevelDb: [80, 80, 80, 80, 80, '80'] },
      { bandLevelDb: [80, 80, 80, 80, 80, Number.NaN] },
      { bandLevelDb: null },
      // bandLimited: a subset of the bands, not empty, with minNanos an integer under the window's.
      { delayWindow: { minNanos: 400 * MS, maxNanos: 2_000 * MS }, bandLimited: { bands: [false, true, true, true, false, false], minNanos: 400 * MS } },
      { bands: [false, true, true, true, true, true], bandLimited: { bands: [true, true, false, false, false, false], minNanos: -1 } },
      { bandLimited: { bands: [false, false, false, false, false, false], minNanos: -1 } },
      { delayWindow: { minNanos: 400 * MS, maxNanos: 2_000 * MS }, bandLimited: { bands: [true, true], minNanos: 40 * MS } },
      { delayWindow: { minNanos: 400 * MS, maxNanos: 2_000 * MS }, bandLimited: { bands: ALL_BANDS, minNanos: 40.5 } },
      { bandLimited: null },
    ];
    for (const overrides of invalid) {
      assert.equal(parseAcousticReport(report(overrides)).ok, false, JSON.stringify(overrides));
    }
  });

  test('plans and acknowledgements', () => {
    const plan = { version: 3, delayNanos: -5, bandGainDb: [null, 0, 0, -3, 0, 0], bandDelayNanos: [0, 0, 0, 0, 0, 0] };
    assert.deepEqual(parseSpeakerPlan({ ...plan, to: 'x' }), { ok: true, value: plan });
    for (const bad of [{ version: 0 }, { delayNanos: 0.5 }, { bandGainDb: [0, 0, 0, 0, 0, '0'] }, { bandDelayNanos: [0] }]) {
      assert.equal(parseSpeakerPlan({ ...plan, ...bad }).ok, false, JSON.stringify(bad));
    }
    assert.deepEqual(parseAcousticAck({ version: 3, accepted: true, reason: 'ignored' }), { ok: true, value: { version: 3, accepted: true } });
    assert.deepEqual(parseAcousticAck({ version: 3, accepted: false, reason: 'out_of_window' }), {
      ok: true,
      value: { version: 3, accepted: false, reason: 'out_of_window' },
    });
    assert.equal(parseAcousticAck({ version: 3, accepted: false, reason: 'Nope!' }).ok, false);
  });

  test('status bodies from the helper are validated', () => {
    const status = {
      planVersion: 2,
      coherent: true,
      maxArrivalSpreadNanos: 120,
      speakers: [
        { peerId: 'a', state: 'aligned', delayNanos: 5, planVersion: 2, ackedVersion: 1, reason: null },
        { peerId: 'b', state: 'wavefront', delayNanos: 900_000_000, planVersion: 2, ackedVersion: 2, reason: null },
        { peerId: 'c', state: 'late', delayNanos: null, planVersion: 0, ackedVersion: 0, reason: null },
      ],
    };
    assert.deepEqual(parseAcousticStatus({ ...status, v: 0, type: 'acoustic.status' }), { ok: true, value: status });
    // A speaker planned on its band-limited program says so (§10.7); false is dropped.
    const limited = { ...status, speakers: [{ ...status.speakers[0]!, bandLimited: true }, { ...status.speakers[1]!, bandLimited: false }] };
    assert.deepEqual(parseAcousticStatus(limited), { ok: true, value: { ...status, speakers: [{ ...status.speakers[0]!, bandLimited: true }, status.speakers[1]!] } });
    assert.equal(parseAcousticStatus({ ...status, speakers: [{ ...status.speakers[0]!, bandLimited: 'yes' }] }).ok, false);
    for (const speaker of [{ state: 'happy' }, { delayNanos: 0.5 }, { peerId: '' }, { reason: 7 }]) {
      const bad = { ...status, speakers: [{ ...status.speakers[0], ...speaker }] };
      assert.equal(parseAcousticStatus(bad).ok, false, JSON.stringify(speaker));
    }
    assert.equal(parseAcousticStatus({ ...status, maxArrivalSpreadNanos: -1 }).ok, false);
    const gains = [null, -24, -3.1, 0, 0, 0];
    const withGains = { ...status, speakers: [{ ...status.speakers[0]!, bandGainDb: gains, equalized: true }] };
    const parsed = parseAcousticStatus(withGains);
    assert.deepEqual(parsed, { ok: true, value: withGains });
    if (parsed.ok) {
      parsed.value.speakers[0]!.bandGainDb![1] = 0;
      assert.equal(gains[1], -24, 'parsed gain arrays are detached');
    }
    for (const bandGainDb of [null, [], [0], [0, 0, 0, 0, 0, 1], [0, 0, 0, 0, 0, -24.1],
      [0, 0, 0, 0, 0, NaN], [0, 0, 0, 0, 0, Infinity], [0, 0, 0, 0, 0, '0'], new Array(6)]) {
      assert.equal(parseAcousticStatus({ ...withGains, speakers: [{ ...withGains.speakers[0], bandGainDb }] }).ok, false);
    }
    assert.equal(parseAcousticStatus({ ...withGains, speakers: [{ ...withGains.speakers[0], equalized: 'yes' }] }).ok, false);

  });

  test('acceptance checks version, window, then band controls', () => {
    const capabilities = { delayWindow: { minNanos: 0, maxNanos: 100 * MS }, bands: [false, true, true, true, true, true], maxBandSpreadNanos: 0 };
    const plan: SpeakerPlan = { version: 2, delayNanos: 10 * MS, bandGainDb: [null, 0, 0, 0, 0, 0], bandDelayNanos: [0, 0, 0, 0, 0, 0] };
    assert.equal(acceptPlan(plan, 1, capabilities), undefined);
    assert.equal(acceptPlan(plan, 2, capabilities), 'stale_version');
    assert.equal(acceptPlan({ ...plan, delayNanos: 101 * MS }, 1, capabilities), 'out_of_window');
    assert.equal(acceptPlan({ ...plan, bandGainDb: [0, 0, 0, 0, 0, 0] }, 1, capabilities), 'unsupported_band');
    assert.equal(acceptPlan({ ...plan, bandGainDb: [null, 1, 0, 0, 0, 0] }, 1, capabilities), 'unsafe_gain');
    assert.equal(acceptPlan({ ...plan, bandDelayNanos: [0, 1, 0, 0, 0, 0] }, 1, capabilities), 'band_delay');
    // Below the window, a plan fits the band-limited program when it mutes every band that lacks (§10.7).
    const limited = { ...capabilities, delayWindow: { minNanos: 400 * MS, maxNanos: 3_000 * MS }, bandLimited: { bands: [false, true, true, true, false, false], minNanos: 40 * MS } };
    const early: SpeakerPlan = { ...plan, delayNanos: 50 * MS, bandGainDb: [null, 0, -3, 0, null, null] };
    assert.equal(acceptPlan(early, 1, limited), undefined);
    assert.equal(acceptPlan({ ...early, bandGainDb: [null, 0, -3, 0, 0, null] }, 1, limited), 'out_of_window');
    assert.equal(acceptPlan({ ...early, delayNanos: 39 * MS }, 1, limited), 'out_of_window');
    const { bandLimited: _limited, ...full } = limited;
    assert.equal(acceptPlan(early, 1, full), 'out_of_window');
  });
});

describe('AcousticPlanner', () => {
  const window = (maxMs = 2_000, minMs = 0) => ({ minNanos: minMs * MS, maxNanos: maxMs * MS });
  const observe = (peerId: string, propagationNanos: number, sigmaNanos = 50_000): ArrivalObservation => ({
    peerId,
    band: 3,
    propagationNanos,
    sigmaNanos,
    ageNanos: 0,
    relevance: 1,
  });
  const reportOf = (observations: ArrivalObservation[], delayWindow = window()): AcousticReport => ({
    delayWindow,
    bands: ALL_BANDS,
    maxBandSpreadNanos: 0,
    observations,
  });
  const delays = (plans: Map<string, SpeakerPlan>) => Object.fromEntries([...plans].map(([id, plan]) => [id, plan.delayNanos]));
  const states = (planner: AcousticPlanner) => Object.fromEntries(planner.status().speakers.map((s) => [s.peerId, s.state]));

  // P2P §49.1: A at (0,0,0), B at (30,0,4), microphone M at (20,0,2), c = 343.2 m/s.
  const TAU_A = 58_565_709;
  const TAU_B = 29_714_566;

  function hillside(): AcousticPlanner {
    const planner = new AcousticPlanner();
    for (const id of ['A', 'B', 'M']) planner.addMember(id, 'speaker');
    planner.report('A', reportOf([]), 0);
    planner.report('B', reportOf([]), 0);
    planner.report('M', reportOf([observe('A', TAU_A), observe('B', TAU_B)]), 0);
    return planner;
  }

  test('two speakers at different elevations: the nearer one waits (P2P §49.1)', () => {
    const planner = hillside();
    const plans = planner.solve(1_000);
    assert.deepEqual(delays(plans), { A: 0, B: TAU_A - TAU_B });
    assert.equal(plans.get('B')!.delayNanos, 28_851_143);
    assert.deepEqual(plans.get('A')!.bandGainDb, [0, 0, 0, 0, 0, 0]);
    assert.equal(planner.planVersion, 1);
    assert.deepEqual(states(planner), { A: 'aligned', B: 'aligned', M: 'unmeasured' });
    const status = planner.status();
    assert.equal(status.coherent, true);
    assert.equal(status.maxArrivalSpreadNanos, 0);
  });

  test('B arriving 3 ms late lowers only B, which is then held for its transition', () => {
    const planner = hillside();
    planner.solve(0);
    assert.ok(planner.ack('A', { version: 1, accepted: true }));
    assert.ok(planner.ack('B', { version: 1, accepted: true }));

    const settled = 3_000_000_000;
    planner.report('M', reportOf([observe('A', TAU_A), observe('B', TAU_B + 3 * MS)]), settled);
    const plans = planner.solve(settled);
    assert.deepEqual(delays(plans), { B: 28_851_143 - 3 * MS });
    assert.equal(plans.get('B')!.version, 2);

    // Inside its hold (settle + 5.886 s ramp) B stays fixed on its way, whatever M hears. A cannot play
    // 3 ms early to match (it is late), so A gets no new plan until B is free to move back.
    planner.report('M', reportOf([observe('A', TAU_A), observe('B', TAU_B)]), settled + 1_000_000_000);
    assert.equal(planner.solve(settled + 1_000_000_000).size, 0);
    assert.equal(states(planner).A, 'late');

    planner.report('M', reportOf([observe('A', TAU_A), observe('B', TAU_B)]), settled + 9_000_000_000);
    assert.deepEqual(delays(planner.solve(settled + 9_000_000_000)), { B: 28_851_143 });
  });

  test('a change inside the deadband publishes nothing', () => {
    const planner = hillside();
    planner.solve(0);
    planner.ack('A', { version: 1, accepted: true });
    planner.ack('B', { version: 1, accepted: true });
    planner.report('M', reportOf([observe('A', TAU_A), observe('B', TAU_B + 50_000)]), 3_000_000_000);
    assert.equal(planner.solve(3_000_000_000).size, 0);
    assert.equal(planner.planVersion, 1);
  });

  function triangle(options: Partial<PlannerOptions> = {}): AcousticPlanner {
    const planner = new AcousticPlanner(options);
    for (const id of ['A', 'B', 'C', 'R1', 'R2', 'R3']) planner.addMember(id, 'speaker');
    for (const id of ['A', 'B', 'C']) planner.report(id, reportOf([]), 0);
    const sigma = 10_000;
    planner.report('R1', reportOf([observe('A', 10 * MS, sigma), observe('B', 50 * MS, sigma)]), 0); // A − B = 40
    planner.report('R2', reportOf([observe('B', 10 * MS, sigma), observe('C', 30 * MS, sigma)]), 0); // B − C = 20
    planner.report('R3', reportOf([observe('A', 10 * MS, sigma), observe('C', 60 * MS, sigma)]), 0); // A − C = 50
    return planner;
  }

  test('an inconsistent cycle: the worst speaker is lowered until masked where it conflicts, not excluded (P2P §57.4)', () => {
    const planner = triangle();
    const plans = planner.solve(0);
    // B (tied worst with A, joined later) is cut 13.1 dB in band 3: 1 dB under a quarter of A at R1 and of C
    // at R2. Its masked observations still time it, with 1/20 of the energy, so A − C stays within 0.5 ms.
    const cut = Math.floor(20 * Math.log10(0.25 * 10 ** (-1 / 20)) * 10) / 10;
    assert.deepEqual(plans.get('B')!.bandGainDb, [0, 0, 0, cut, 0, 0]);
    const bandStatus = planner.status().speakers.find((entry) => entry.peerId === 'B')!;
    assert.equal(bandStatus.equalized, true);
    assert.deepEqual(bandStatus.bandGainDb, plans.get('B')!.bandGainDb);
    bandStatus.bandGainDb![3] = 0;
    assert.equal(planner.status().speakers.find((entry) => entry.peerId === 'B')!.bandGainDb![3], cut);

    assert.deepEqual(plans.get('A')!.bandGainDb, [0, 0, 0, 0, 0, 0]);
    assert.ok(Math.abs(plans.get('A')!.delayNanos - plans.get('C')!.delayNanos - 50 * MS) < 0.5 * MS);
    assert.deepEqual(states(planner), { A: 'aligned', B: 'aligned', C: 'aligned', R1: 'unmeasured', R2: 'unmeasured', R3: 'unmeasured' });
    assert.equal(planner.status().coherent, true);
  });

  test('an inconsistent cycle is not declared coherent; the worst speaker is excluded (P2P §49.2)', () => {
    const planner = new AcousticPlanner({ thinByLevel: false });
    for (const id of ['A', 'B', 'C', 'R1', 'R2', 'R3']) planner.addMember(id, 'speaker');
    for (const id of ['A', 'B', 'C']) planner.report(id, reportOf([]), 0);
    const sigma = 10_000;
    planner.report('R1', reportOf([observe('A', 10 * MS, sigma), observe('B', 50 * MS, sigma)]), 0); // A − B = 40
    planner.report('R2', reportOf([observe('B', 10 * MS, sigma), observe('C', 30 * MS, sigma)]), 0); // B − C = 20
    planner.report('R3', reportOf([observe('A', 10 * MS, sigma), observe('C', 60 * MS, sigma)]), 0); // A − C = 50
    const plans = planner.solve(0);

    // The minimum (53.3, 16.7, 0) leaves ±3.3 ms: A−B misses by 3 333 334 ns after rounding, the most.
    // A and B tie, and B joined later, so B goes; A − C = 50 ms then holds exactly.
    assert.deepEqual(delays(plans), { A: 50 * MS, C: 0 });
    assert.deepEqual(states(planner), { A: 'aligned', B: 'excluded', C: 'aligned', R1: 'unmeasured', R2: 'unmeasured', R3: 'unmeasured' });
    assert.equal(planner.status().coherent, false);
  });

  test('an undelayable PA stays at 0 and a phone that would have to play early is late', () => {
    const planner = new AcousticPlanner();
    planner.addMember('dj', 'host');
    planner.addMember('near', 'speaker');
    planner.addMember('late', 'speaker');
    planner.report('dj', reportOf([], window(0)), 0);
    planner.report('near', reportOf([observe('dj', 20 * MS), observe('near', 5 * MS)]), 0);
    planner.report('late', reportOf([observe('dj', 5 * MS), observe('late', 20 * MS)]), 0);
    const plans = planner.solve(0);
    assert.deepEqual(delays(plans), { dj: 0, near: 15 * MS });
    assert.deepEqual(states(planner), { dj: 'aligned', near: 'aligned', late: 'late' });
    assert.equal(planner.status().coherent, true);
  });

  // §10: the PA plays at once; a phone plays only where its program arrives before the PA's wavefront.
  const masked = (peerId: string, propagationNanos: number, sigmaNanos = 50_000): ArrivalObservation => ({
    ...observe(peerId, propagationNanos, sigmaNanos),
    relevance: 0.05,
  });

  test('every phone the wavefront outruns is late in one solve, beyond the exclusion limit (§10.2)', () => {
    const planner = new AcousticPlanner();
    planner.addMember('dj', 'host');
    planner.report('dj', reportOf([], window(0)), 0);
    // Twelve phones 17–72 m from the PA (50–210 ms) with a 300 ms delivery bound, and two farther out.
    const near = Array.from({ length: 12 }, (_, i) => [`n${i}`, (50 + 15 * i) * MS] as const);
    const far = [['f1', 400 * MS], ['f2', 650 * MS]] as const;
    for (const [id, tau] of [...near, ...far]) {
      planner.addMember(id, 'speaker');
      planner.report(id, reportOf([observe('dj', tau), observe(id, 300_000)], window(3_000, 300)), 0);
    }
    const plans = planner.solve(0);
    assert.deepEqual(delays(plans), { dj: 0, f1: 400 * MS - 300_000, f2: 650 * MS - 300_000 });
    const all = states(planner);
    assert.deepEqual(near.map(([id]) => all[id]), new Array(12).fill('late'));
    assert.equal(planner.status().coherent, true);
  });

  test('the DJ zone\'s look-ahead: the host waits for its nearest speakers\' delivery, up to its window (§10.7)', () => {
    const planner = new AcousticPlanner();
    planner.addMember('dj', 'host');
    // The DJ set may wait up to 300 ms.
    planner.report('dj', reportOf([], window(300)), 0);
    const near = Array.from({ length: 12 }, (_, i) => [`n${i}`, (50 + 15 * i) * MS] as const);
    const far = [['f1', 400 * MS]] as const;
    const reportAll = (boundMs: number, at: number) => {
      for (const [id, tau] of [...near, ...far]) {
        planner.addMember(id, 'speaker');
        planner.report(id, reportOf([observe('dj', tau), observe(id, 300_000)], window(3_000, boundMs)), at);
      }
    };
    reportAll(300, 0);
    // Each needs the host at its window minimum less its front (300 − τ + 0.3 ms); the host waits for
    // 90 % of the twelve it can help: all but n0 (the nearest, 250.3 ms).
    const host = 300 * MS - 65 * MS + 300_000;
    let plans = planner.solve(0);
    assert.equal(plans.get('dj')!.delayNanos, host);
    const all = states(planner);
    assert.equal(all.n0, 'late');
    for (const [id, tau] of [...near.slice(1), ...far]) {
      assert.equal(plans.get(id)!.delayNanos, host + tau - 300_000, id);
      assert.equal(all[id], 'aligned', id);
    }
    // Delivery 10 ms faster: within the deadband, the host keeps its delay; 50 ms faster, it comes down.
    reportAll(290, 1e12);
    plans = planner.solve(1e12);
    assert.equal(plans.get('dj')?.delayNanos ?? host, host);
    reportAll(250, 2e12);
    plans = planner.solve(2e12);
    assert.equal(plans.get('dj')!.delayNanos, host - 50 * MS);
    // Without a look-ahead (window {0, 0}) the same phones are late, as before.
    const fixed = new AcousticPlanner();
    fixed.addMember('dj', 'host');
    fixed.report('dj', reportOf([], window(0)), 0);
    for (const [id, tau] of near) {
      fixed.addMember(id, 'speaker');
      fixed.report(id, reportOf([observe('dj', tau), observe(id, 300_000)], window(3_000, 300)), 0);
    }
    fixed.solve(0);
    assert.ok(near.every(([id]) => states(fixed)[id] === 'late'));
  });

  test('a speaker too slow for the full program plays its band-limited one instead of being late (§10.7)', () => {
    const planner = new AcousticPlanner();
    planner.addMember('dj', 'host');
    planner.report('dj', reportOf([], window(0)), 0);
    const mids = [false, true, true, true, false, false];
    for (const id of ['near', 'slow', 'lone']) planner.addMember(id, 'speaker');
    // Near the PA (30 ms), 400 ms of delivery for the full program but 20 ms for the mids alone.
    planner.report('near', { ...reportOf([observe('dj', 30 * MS), observe('near', 300_000)], window(3_000, 400)), bandLimited: { bands: mids, minNanos: 20 * MS } }, 0);
    // The same without a lighter program: late.
    planner.report('slow', reportOf([observe('dj', 32 * MS), observe('slow', 300_000)], window(3_000, 400)), 0);
    // Alone where the PA is masked (its wavefront at 100 ms), 500 ms for the full program, 60 ms band-limited.
    planner.report('lone', { ...reportOf([masked('dj', 100 * MS), observe('lone', 300_000)], window(3_000, 500)), bandLimited: { bands: mids, minNanos: 60 * MS } }, 0);
    const plans = planner.solve(0);
    assert.equal(plans.get('near')!.delayNanos, 30 * MS - 300_000);
    assert.deepEqual(plans.get('near')!.bandGainDb, [null, 0, 0, 0, null, null]);
    assert.equal(plans.get('lone')!.delayNanos, 100 * MS - 300_000);
    assert.deepEqual(plans.get('lone')!.bandGainDb, [null, 0, 0, 0, null, null]);
    assert.deepEqual(states(planner), { dj: 'aligned', near: 'aligned', slow: 'late', lone: 'wavefront' });
    const limited = Object.fromEntries(planner.status().speakers.map((s) => [s.peerId, s.bandLimited === true]));
    assert.deepEqual(limited, { dj: false, near: true, slow: false, lone: true });
    assert.equal(planner.status().speakers.find((s) => s.peerId === 'near')!.equalized, false);
    assert.equal(planner.status().speakers.find((s) => s.peerId === 'slow')!.bandGainDb, undefined);
    // The phone accepts it: below its full window, with the bands its lighter program lacks muted.
    const capabilities = { delayWindow: window(3_000, 400), bands: ALL_BANDS, maxBandSpreadNanos: 0, bandLimited: { bands: mids, minNanos: 20 * MS } };
    assert.equal(acceptPlan(plans.get('near')!, 0, capabilities), undefined);
  });

  test('a lone speaker plays on the host wavefront where the host is masked (§10.3)', () => {
    // The first §10 slice: the wavefront runs to the end of the window (the relay field off).
    const planner = new AcousticPlanner({ relay: false });
    planner.addMember('dj', 'host');
    planner.report('dj', reportOf([], window(0)), 0);
    const members = {
      far: [masked('dj', 900 * MS, 2 * MS), observe('far', 300_000)], // 309 m away
      behind: [masked('dj', 120 * MS), observe('behind', 300_000)], // behind the PA, delivery too slow
      edge: [masked('dj', 3_100 * MS, 2 * MS)], // beyond the 3 s budget
      vague: [masked('dj', 900 * MS, 12 * MS)], // too imprecise even for a masked host
      // Audible together and unverifiable (κσ > ε_t): within 1 ms it plays on the front, fused with the
      // host (§10.7); 2 ms is too vague to play beside an audible host.
      unmasked: [{ ...observe('dj', 900 * MS, 800_000), relevance: 0.5 }],
      unmaskedVague: [{ ...observe('dj', 900 * MS, 2 * MS), relevance: 0.5 }],
    };
    for (const [id, observations] of Object.entries(members)) {
      planner.addMember(id, 'speaker');
      planner.report(id, reportOf(observations, window(3_000, 300)), 0);
    }
    const plans = planner.solve(0);
    assert.deepEqual(delays(plans), { far: 900 * MS - 300_000, unmasked: 900 * MS });
    assert.deepEqual(states(planner), {
      dj: 'unmeasured', far: 'wavefront', behind: 'late', edge: 'infeasible', vague: 'unmeasured', unmasked: 'wavefront', unmaskedVague: 'unmeasured',
    });
    assert.equal(planner.status().coherent, false);
  });

  // P2P §57: far from the PA, a faint host (under −40 dB) no longer sets the time.
  const faint = (peerId: string, propagationNanos: number, band = 3): ArrivalObservation => ({
    ...observe(peerId, propagationNanos, 2 * MS),
    band,
    relevance: 0.005,
  });

  test('the relay field: the wavefront up to the plateau, a faint host relayed there, an audible one followed to 1.5 s (P2P §57)', () => {
    const planner = new AcousticPlanner();
    planner.addMember('dj', 'host');
    planner.report('dj', reportOf([], window(0)), 0);
    const members = {
      near: [masked('dj', 400 * MS, 2 * MS), observe('near', 300_000)], // on the front, below the plateau
      far: [faint('dj', 2_400 * MS), observe('far', 300_000)], // 820 m, the host faint: relays at 600 ms
      shadow: [faint('dj', 120 * MS), observe('shadow', 300_000)], // behind a hill: never late, plays at its minimum
      loud: [masked('dj', 1_200 * MS, 2 * MS), observe('loud', 300_000)], // the host still audible: its front
      beyond: [masked('dj', 2_000 * MS, 2 * MS), observe('beyond', 300_000)], // audible, past 1.5 s: stops there
    };
    for (const [id, observations] of Object.entries(members)) {
      planner.addMember(id, 'speaker');
      planner.report(id, reportOf(observations, window(3_000, 300)), 0);
    }
    const plans = planner.solve(0);
    assert.deepEqual(delays(plans), { near: 400 * MS - 300_000, far: 600 * MS, shadow: 300 * MS, loud: 1_200 * MS - 300_000, beyond: 1_500 * MS });
    assert.deepEqual(states(planner), { dj: 'unmeasured', near: 'wavefront', far: 'relay', shadow: 'relay', loud: 'wavefront', beyond: 'relay' });
    // Beyond 1.5 s the host (−26 dB) still reaches it, 0.5 s later: the band is cut until masked (muted,
    // since it keeps others). The faint host's late copy is harmless: far and shadow keep every band.
    assert.deepEqual(plans.get('beyond')!.bandGainDb, [0, 0, 0, null, 0, 0]);
    assert.equal(planner.status().speakers.find((s) => s.peerId === 'beyond')!.equalized, true);
    assert.deepEqual(plans.get('far')!.bandGainDb, [0, 0, 0, 0, 0, 0]);
    assert.equal(planner.status().coherent, true);
  });

  test('a relayed speaker keeps the bands the host lost and is cut where the host still carries (P2P §57.3)', () => {
    const planner = new AcousticPlanner();
    planner.addMember('dj', 'host');
    planner.report('dj', reportOf([], window(0)), 0);
    planner.addMember('far', 'speaker');
    // 820 m out: the PA's treble and mids are gone (−46 dB), its bass still carries (−26 dB).
    planner.report('far', reportOf([
      { ...masked('dj', 2_400 * MS, 2 * MS), band: 1 }, faint('dj', 2_400 * MS, 3), faint('dj', 2_400 * MS, 5),
      { ...observe('far', 300_000), band: 1 }, observe('far', 300_000), { ...observe('far', 300_000), band: 5 },
    ], window(3_000, 300)), 0);
    const plans = planner.solve(0);
    assert.equal(plans.get('far')!.delayNanos, 600 * MS);
    assert.deepEqual(plans.get('far')!.bandGainDb, [0, null, 0, 0, 0, 0]);
    assert.equal(states(planner).far, 'relay');
  });

  test('the plateau rises with the relayed speakers\' delivery, up to 1.5 s (P2P §57.1)', () => {
    const plateau = (minimumMs: number) => {
      const planner = new AcousticPlanner();
      planner.addMember('dj', 'host');
      planner.report('dj', reportOf([], window(0)), 0);
      for (const id of ['a', 'b']) {
        planner.addMember(id, 'speaker');
        planner.report(id, reportOf([faint('dj', 2_400 * MS), observe(id, 300_000)], window(3_000, minimumMs)), 0);
      }
      return delays(planner.solve(0));
    };
    assert.deepEqual(plateau(300), { a: 600 * MS, b: 600 * MS });
    assert.deepEqual(plateau(900), { a: 900 * MS, b: 900 * MS });
    assert.deepEqual(plateau(2_000), { a: 2_000 * MS, b: 2_000 * MS }); // over 1.5 s: each at its own minimum
  });

  test('in a relay zone a quiet phone leans towards the louder speaker it hears, masked (P2P §57.1)', () => {
    const run = (relayZoneRelevance: number) => {
      const planner = new AcousticPlanner({ relayZoneRelevance });
      planner.addMember('dj', 'host');
      planner.report('dj', reportOf([], window(0)), 0);
      for (const id of ['boom', 'phone']) planner.addMember(id, 'speaker');
      // The boombox is heard at the phone 60 ms after it plays, at −20 dB (masked); the phone is not
      // heard at the boombox. Both hear the PA faint, 20 ms apart.
      planner.report('boom', reportOf([observe('boom', 300_000), faint('dj', 2_400 * MS)], window(3_000, 300)), 0);
      planner.report('phone', reportOf([observe('phone', 300_000), { ...observe('boom', 60 * MS), relevance: 0.1 }, faint('dj', 2_420 * MS)], window(3_000, 300)), 0);
      return delays(planner.solve(0));
    };
    // One zone on the PA's shifted cone (its mean at 600 ms), the phone in step with the boombox at its
    // own microphone: 59.7 ms after it.
    const zone = run(0.01);
    assert.equal(zone.phone! - zone.boom!, 59_700_000);
    assert.equal(zone.boom! + zone.phone!, 1_200_000_000);
    // Two zones when the boombox is not counted: each on the shifted cone alone, 20 ms apart.
    const apart = run(0.2);
    assert.deepEqual(apart, { boom: 600 * MS, phone: 600 * MS });
  });

  test('a far cluster where the host is faint relays together at the plateau, aligned within itself', () => {
    const planner = new AcousticPlanner();
    planner.addMember('dj', 'host');
    planner.report('dj', reportOf([], window(0)), 0);
    for (const id of ['A', 'B']) planner.addMember(id, 'speaker');
    planner.report('A', reportOf([observe('A', 300_000), observe('B', 900_000), faint('dj', 2_400 * MS)], window(3_000, 300)), 0);
    planner.report('B', reportOf([observe('B', 300_000), observe('A', 900_000), faint('dj', 2_404 * MS)], window(3_000, 300)), 0);
    const plans = planner.solve(0);
    assert.deepEqual(delays(plans), { A: 600 * MS, B: 600 * MS });
    assert.deepEqual(states(planner), { dj: 'unmeasured', A: 'relay', B: 'relay' });
  });

  test('a cluster out of the host\'s earshot aligns within itself and sits on the wavefront (§10.3)', () => {
    const planner = new AcousticPlanner();
    planner.addMember('dj', 'host');
    planner.report('dj', reportOf([], window(0)), 0);
    for (const id of ['A', 'B']) planner.addMember(id, 'speaker');
    // A and B hear each other, 20 cm apart (0.6 ms later than themselves at each microphone); the PA's
    // wavefront reaches A at 600 ms and B at 604 ms, measured to 1 ms.
    planner.report('A', reportOf([observe('A', 300_000), observe('B', 900_000), masked('dj', 600 * MS, MS)], window(3_000, 300)), 0);
    planner.report('B', reportOf([observe('B', 300_000), observe('A', 900_000), masked('dj', 604 * MS, MS)], window(3_000, 300)), 0);
    const plans = planner.solve(0);
    // Within the cluster they play together (A − B = 0). Each is timed where its sound goes (P2P §56.3):
    // A meets the front at its own microphone (600 − 0.3) and at B's (604 − 0.9), B at its own (604 − 0.3)
    // and at A's (600 − 0.9), all with the same energy; on average 601.4 ms.
    assert.deepEqual(delays(plans), { A: 601_400_000, B: 601_400_000 });
    assert.deepEqual(states(planner), { dj: 'unmeasured', A: 'aligned', B: 'aligned' });
  });

  test('a lone speaker is timed where its sound goes, weighted by its energy at each microphone (P2P §56.3)', () => {
    const planner = new AcousticPlanner();
    planner.addMember('dj', 'host');
    planner.report('dj', reportOf([], window(0)), 0);
    for (const id of ['boom', 'u']) planner.addMember(id, 'speaker');
    // The PA's front passes boom at 600 ms. Upstream, u hears the PA's front at 500 ms and boom 20 ms
    // after it plays, at 0.2 of u's own level (masked there, so no row joins them).
    planner.report('boom', reportOf([masked('dj', 600 * MS, MS), observe('boom', 300_000)], window(3_000, 300)), 0);
    planner.report('u', reportOf([masked('dj', 500 * MS, MS), observe('u', 300_000), { ...observe('boom', 20 * MS), relevance: 0.2 }], window(3_000, 300)), 0);
    const plans = planner.solve(0);
    const floor = 100_000 ** 2;
    const own = 1 / (MS ** 2 + 50_000 ** 2 + floor);
    const there = 0.04 / (MS ** 2 + 50_000 ** 2 + floor);
    const expected = (own * (600 * MS - 300_000) + there * (500 * MS - 20 * MS)) / (own + there);
    assert.ok(Math.abs(plans.get('boom')!.delayNanos - expected) <= 1, `${plans.get('boom')!.delayNanos} vs ${expected}`);
    assert.ok(plans.get('boom')!.delayNanos < 600 * MS - 300_000, 'earlier than its own front: its sound also goes upstream');
    assert.equal(plans.get('u')!.delayNanos, 500 * MS - 300_000);
    assert.deepEqual(states(planner), { dj: 'unmeasured', boom: 'wavefront', u: 'wavefront' });
  });

  test('timed where its sound goes, a speaker still leads the host\'s front at its position by 20 ms at most', () => {
    const planner = new AcousticPlanner();
    planner.addMember('dj', 'host');
    planner.report('dj', reportOf([], window(0)), 0);
    planner.addMember('boom', 'speaker');
    planner.addMember('listener', 'speaker'); // a microphone that plays nothing, like the floor reference
    planner.report('boom', reportOf([masked('dj', 600 * MS, MS), observe('boom', 300_000)], window(3_000, 300)), 0);
    // Upstream, boom is all the listener hears: averaged alone, the two would ask for 539.85 ms.
    planner.report('listener', { ...reportOf([masked('dj', 500 * MS, MS), observe('boom', 20 * MS)], window(0)), bands: [false, false, false, false, false, false] }, 0);
    const plans = planner.solve(0);
    assert.equal(plans.get('boom')!.delayNanos, 600 * MS - 300_000 - 20 * MS);
    assert.equal(states(planner).boom, 'wavefront');
  });

  // P2P §56.4: the garden's boombox facing the stage, heard at a neighbour's microphone 130 ms off the PA.
  function boombox(options: Partial<PlannerOptions> = {}): AcousticPlanner {
    const planner = new AcousticPlanner({ ...options });
    planner.addMember('dj', 'host');
    planner.addMember('near', 'speaker');
    planner.addMember('boom', 'speaker');
    planner.report('dj', reportOf([], window(0)), 0);
    // Too imprecise (κσ = 1.2 ms > ε_t) to verify an alignment, audible (0.4), and 130 ms off.
    const intruder: ArrivalObservation = { ...observe('boom', 50 * MS, 600_000), relevance: 0.4 };
    planner.report('near', reportOf([observe('dj', 20 * MS), observe('near', 300_000), intruder]), 0);
    planner.report('boom', reportOf([observe('dj', 100 * MS), observe('boom', 300_000)]), 0);
    return planner;
  }

  test('an imprecise observation still proves an echo, and the intruding band is attenuated until masked', () => {
    const planner = boombox();
    const plans = planner.solve(0);
    assert.deepEqual(delays(plans), { dj: 0, near: 19_700_000, boom: 99_700_000 });
    // Masked at near's microphone: 0.4 · g under 0.25 · (1 dB margin) of the loudest there.
    const cut = Math.floor(20 * Math.log10((0.25 * 10 ** (-1 / 20)) / 0.4) * 10) / 10;
    assert.deepEqual(plans.get('boom')!.bandGainDb, [0, 0, 0, cut, 0, 0]);
    assert.ok(cut < -5 && cut > -6);
    assert.deepEqual(plans.get('near')!.bandGainDb, [0, 0, 0, 0, 0, 0]);
    assert.deepEqual(states(planner), { dj: 'aligned', near: 'aligned', boom: 'aligned' });
    assert.equal(planner.status().coherent, true);
  });

  test('without equalization the same echo excludes the intruder instead of passing unseen', () => {
    const planner = boombox({ equalize: false, thinByLevel: false });
    const plans = planner.solve(0);
    assert.deepEqual(delays(plans), { dj: 0, near: 19_700_000 });
    assert.equal(states(planner).boom, 'excluded');
    // Thinning by level lowers it instead, to the same cut equalization makes.
    const thinned = boombox({ equalize: false }).solve(0);
    assert.deepEqual(thinned.get('boom')!.bandGainDb, [0, 0, 0, -5.1, 0, 0]);
  });

  test('a silent phone\'s microphone still counts: its listeners hear whoever plays, relative to them', () => {
    const planner = new AcousticPlanner();
    planner.addMember('dj', 'host');
    planner.report('dj', reportOf([], window(0)), 0);
    for (const id of ['S', 'q']) planner.addMember(id, 'speaker');
    planner.report('S', reportOf([observe('dj', 50 * MS), observe('S', 300_000)]), 0);
    // q cannot play before 300 ms, long after the PA's front at 20 ms: it is late. Beside its own
    // loudspeaker, S (0.2) was masked; with q silent, S is 3.5 dB under the PA (0.3) there, 30 ms late.
    const quiet = (peerId: string, propagationNanos: number, relevance: number) => ({ ...observe(peerId, propagationNanos), relevance });
    planner.report('q', reportOf([quiet('dj', 20 * MS, 0.3), observe('q', 300_000), quiet('S', 300_000, 0.2)], window(2_000, 300)), 0);
    const plans = planner.solve(0);
    assert.deepEqual(states(planner), { dj: 'aligned', S: 'aligned', q: 'late' });
    const cut = Math.floor(20 * Math.log10((0.25 * 10 ** (-1 / 20) * 0.3) / 0.2) * 10) / 10;
    assert.deepEqual(plans.get('S')!.bandGainDb, [0, 0, 0, cut, 0, 0]);
  });

  test('two friends\' phones: one is lowered where they conflict, the other equalized where its friend stood (P2P §57.4)', () => {
    const planner = new AcousticPlanner();
    planner.addMember('dj', 'host');
    planner.report('dj', reportOf([], window(0)), 0);
    for (const id of ['A', 'B']) planner.addMember(id, 'speaker');
    const other = (peerId: string) => ({ ...observe(peerId, 3 * MS), relevance: 0.5 });
    planner.report('A', reportOf([observe('dj', 20 * MS), observe('A', 300_000), other('B')]), 0);
    planner.report('B', reportOf([observe('dj', 20 * MS), observe('B', 300_000), other('A')]), 0);
    const plans = planner.solve(0);
    // B is lowered until A and the PA mask it at both microphones (−13.1 dB), and A is cut until the PA
    // masks it at B's (−7.1 dB). Both still play, within 0.6 ms of each other.
    assert.deepEqual(plans.get('B')!.bandGainDb, [0, 0, 0, -13.1, 0, 0]);
    assert.deepEqual(plans.get('A')!.bandGainDb, [0, 0, 0, -7.1, 0, 0]);
    assert.ok(Math.abs(plans.get('A')!.delayNanos - plans.get('B')!.delayNanos) < 0.6 * MS);
    assert.deepEqual(states(planner), { dj: 'aligned', A: 'aligned', B: 'aligned' });
  });

  /** Pairs of friends far apart, all hearing the PA and connected through it. */
  function friendPairs(pairs: ReadonlyArray<readonly [string, string]>, options: Partial<PlannerOptions> = {}): AcousticPlanner {
    const planner = new AcousticPlanner(options);
    planner.addMember('dj', 'host');
    planner.report('dj', reportOf([], window(0)), 0);
    for (const pair of pairs) for (const id of pair) planner.addMember(id, 'speaker');
    const other = (peerId: string) => ({ ...observe(peerId, 3 * MS), relevance: 0.5 });
    for (const [index, [first, second]] of pairs.entries()) {
      const front = (index + 1) * 20 * MS;
      planner.report(first, reportOf([observe('dj', front), observe(first, 300_000), other(second)]), 0);
      planner.report(second, reportOf([observe('dj', front), observe(second, 300_000), other(first)]), 0);
    }
    return planner;
  }

  const twoPairs = (options?: Partial<PlannerOptions>) => friendPairs([['A', 'B'], ['C', 'D']], options);

  test('separate conflicts in one component are each lowered, as a single conflict is (P2P §57.4)', () => {
    const planner = twoPairs();
    const plans = planner.solve(0);
    // Each pair ends as the two friends above: the later joiner lowered −13.1 dB, the other −7.1 dB.
    assert.deepEqual(plans.get('B')!.bandGainDb, [0, 0, 0, -13.1, 0, 0]);
    assert.deepEqual(plans.get('A')!.bandGainDb, [0, 0, 0, -7.1, 0, 0]);
    assert.deepEqual(plans.get('D')!.bandGainDb, [0, 0, 0, -13.1, 0, 0]);
    assert.deepEqual(plans.get('C')!.bandGainDb, [0, 0, 0, -7.1, 0, 0]);
    assert.deepEqual(states(planner), { dj: 'aligned', A: 'aligned', B: 'aligned', C: 'aligned', D: 'aligned' });
  });

  test('lowering many independent conflicts keeps the plans of each individual pair', () => {
    const pairs = Array.from({ length: 24 }, (_, i) => [`A${i}`, `B${i}`] as const);
    const planner = friendPairs(pairs);
    const plans = planner.solve(0);
    assert.equal(plans.size, 49);
    const reference = friendPairs([['A', 'B']]).solve(0);
    for (const [index, pair] of pairs.entries()) {
      for (const [participant, id] of pair.entries()) {
        const single = reference.get(participant === 0 ? 'A' : 'B')!;
        const plan = plans.get(id)!;
        assert.deepEqual(plan.bandGainDb, single.bandGainDb);
        assert.equal(plan.delayNanos, single.delayNanos + index * 20 * MS);
      }
    }
  });

  test('the exclusion budget is at least maxExclusions, and a share of the component\'s speakers', () => {
    const tight = twoPairs({ thinByLevel: false, maxExclusions: 1, maxExclusionShare: 0 });
    tight.solve(0);
    assert.deepEqual(Object.values(states(tight)).filter((state) => state === 'excluded').length, 1);
    assert.ok(Object.values(states(tight)).includes('incoherent'));
    const shared = twoPairs({ thinByLevel: false, maxExclusions: 1, maxExclusionShare: 0.5 });
    shared.solve(0);
    assert.deepEqual(states(shared), { dj: 'aligned', A: 'aligned', B: 'excluded', C: 'aligned', D: 'excluded' });
  });

  test('two friends\' phones: one is thinned, and the other is equalized to be masked where its friend stood', () => {
    const planner = new AcousticPlanner({ thinByLevel: false });
    planner.addMember('dj', 'host');
    planner.report('dj', reportOf([], window(0)), 0);
    for (const id of ['A', 'B']) planner.addMember(id, 'speaker');
    const other = (peerId: string) => ({ ...observe(peerId, 3 * MS), relevance: 0.5 });
    planner.report('A', reportOf([observe('dj', 20 * MS), observe('A', 300_000), other('B')]), 0);
    planner.report('B', reportOf([observe('dj', 20 * MS), observe('B', 300_000), other('A')]), 0);
    const plans = planner.solve(0);
    // Each is loudest at its own microphone, where the other arrives 2.7 ms late, so neither is
    // equalized there: B (the later joiner) is excluded. A then still arrives 2.7 ms off the PA at B's
    // microphone, at half the PA's level: its band is cut until the PA masks it there. Without
    // equalization A would be excluded too.
    assert.deepEqual(delays(plans), { dj: 0, A: 19_700_000 });
    const cut = Math.floor(20 * Math.log10((0.25 * 10 ** (-1 / 20)) / 0.5) * 10) / 10;
    assert.deepEqual(plans.get('A')!.bandGainDb, [0, 0, 0, cut, 0, 0]);
    assert.deepEqual(states(planner), { dj: 'aligned', A: 'aligned', B: 'excluded' });
  });

  test('a component that hears neither the host nor its wavefront waits instead of anchoring at 0 (P2P §56.5)', () => {
    const planner = new AcousticPlanner();
    planner.addMember('dj', 'host');
    planner.report('dj', reportOf([], window(0)), 0);
    for (const id of ['top', 'lone']) planner.addMember(id, 'speaker');
    // The garden's back lawn: the lone phone hears the PA top 168 ms after it plays, and neither hears the
    // host. They align with each other, but nothing ties them to the host's cone: formerly the top was
    // anchored at 0 ms, 0.39 s ahead of the PA's sound there.
    planner.report('top', reportOf([observe('top', 300_000)], window(3_000, 0)), 0);
    planner.report('lone', reportOf([observe('lone', 300_000), observe('top', 168 * MS)], window(3_000, 0)), 0);
    assert.equal(planner.solve(0).size, 0);
    assert.deepEqual(states(planner), { dj: 'unmeasured', top: 'unmeasured', lone: 'unmeasured' });
  });

  test('a group that listened and found the host inaudible relays at the plateau; one merely unmeasured waits (P2P §57.2)', () => {
    const run = (hostInaudible: boolean, options: Partial<PlannerOptions> = {}) => {
      const planner = new AcousticPlanner(options);
      planner.addMember('dj', 'host');
      planner.report('dj', reportOf([], window(0)), 0);
      for (const id of ['top', 'lone', 'solo']) planner.addMember(id, 'speaker');
      const flag = hostInaudible ? { hostInaudible: true } : {};
      planner.report('top', { ...reportOf([observe('top', 300_000)], window(3_000, 300)), ...flag }, 0);
      planner.report('lone', { ...reportOf([observe('lone', 300_000), observe('top', 168 * MS)], window(3_000, 300)), ...flag }, 0);
      planner.report('solo', { ...reportOf([observe('solo', 300_000)], window(3_000, 700)), ...flag }, 0);
      return { plans: delays(planner.solve(0)), states: states(planner) };
    };
    // Behind the hills: nobody hears the PA. The pair aligns within itself (at lone's microphone top
    // arrives with lone's own sound), around the plateau. Solo's delivery needs 700 ms, and of three
    // relaying speakers the 90th percentile is the slowest, so the plateau rises to 700 ms for all.
    const heard = run(true);
    assert.equal(heard.plans.lone! - heard.plans.top!, 168 * MS - 300_000);
    assert.ok(Math.abs((heard.plans.top! + heard.plans.lone!) / 2 - 700 * MS) < MS, JSON.stringify(heard.plans));
    assert.equal(heard.plans.solo, 700 * MS);
    assert.deepEqual(heard.states, { dj: 'unmeasured', top: 'relay', lone: 'relay', solo: 'relay' });
    assert.deepEqual(run(false).states, { dj: 'unmeasured', top: 'unmeasured', lone: 'unmeasured', solo: 'unmeasured' });
    assert.deepEqual(run(true, { relay: false }).states, { dj: 'unmeasured', top: 'unmeasured', lone: 'unmeasured', solo: 'unmeasured' });
  });

  test('a speaker whose delivery promises nothing is late and does not pin its neighbours to its instant (§10.2)', () => {
    const planner = new AcousticPlanner();
    planner.addMember('dj', 'host');
    planner.report('dj', reportOf([], window(0)), 0);
    for (const id of ['A', 'B']) planner.addMember(id, 'speaker');
    planner.report('A', reportOf([observe('A', 300_000), observe('B', 900_000), faint('dj', 2_400 * MS)], window(3_000, 300)), 0);
    planner.report('B', reportOf([observe('B', 300_000), observe('A', 900_000), faint('dj', 2_404 * MS)], window(3_000, 3_000)), 0);
    const plans = planner.solve(0);
    assert.deepEqual(delays(plans), { A: 600 * MS });
    assert.deepEqual(states(planner), { dj: 'unmeasured', A: 'relay', B: 'late' });
  });

  test('a speaker linked only to its own microphone aligns with nobody, so it gets no plan', () => {
    const planner = new AcousticPlanner();
    for (const id of ['A', 'B']) planner.addMember(id, 'speaker');
    planner.report('A', reportOf([observe('A', 300_000)]), 0);
    planner.report('B', reportOf([observe('B', 300_000)]), 0);
    assert.equal(planner.solve(0).size, 0);
    assert.deepEqual(states(planner), { A: 'unmeasured', B: 'unmeasured' });
  });

  test('a masked contributor neither constrains nor needs to be coherent at a point', () => {
    const quiet = (peerId: string, propagationNanos: number) => ({ ...observe(peerId, propagationNanos), relevance: 0.1 });
    const planner = new AcousticPlanner();
    for (const id of ['A', 'B', 'C', 'R1', 'R2', 'R3']) planner.addMember(id, 'speaker');
    for (const id of ['A', 'B', 'C']) planner.report(id, reportOf([]), 0);
    // The §49.2 triangle again, but C is 20 dB under A at R3, so R3 does not count.
    planner.report('R1', reportOf([observe('A', 10 * MS), observe('B', 50 * MS)]), 0);
    planner.report('R2', reportOf([observe('B', 10 * MS), observe('C', 30 * MS)]), 0);
    planner.report('R3', reportOf([observe('A', 10 * MS), quiet('C', 60 * MS)]), 0);
    const plans = planner.solve(0);
    // A − B = 40 and B − C = 20 hold exactly; nothing pulls them apart.
    assert.deepEqual(delays(plans), { A: 60 * MS, B: 20 * MS, C: 0 });
    assert.deepEqual(Object.values(states(planner)).slice(0, 3), ['aligned', 'aligned', 'aligned']);
    assert.equal(planner.status().maxArrivalSpreadNanos, 0);
  });

  test('imprecise, unknown-peer, and unreported observations do not connect a speaker', () => {
    const planner = new AcousticPlanner();
    for (const id of ['A', 'B']) planner.addMember(id, 'speaker');
    planner.addMember('silent', 'speaker');
    planner.report('A', reportOf([observe('B', 10 * MS, 600_000), observe('ghost', 3 * MS), observe('silent', 4 * MS)]), 0);
    planner.report('B', reportOf([]), 0);
    assert.equal(planner.solve(0).size, 0);
    assert.deepEqual(states(planner), { A: 'unmeasured', B: 'unmeasured', silent: 'waiting' });
  });

  test('acknowledgements: rejections are reported, stale versions ignored', () => {
    const planner = hillside();
    planner.solve(0);
    assert.equal(planner.ack('B', { version: 7, accepted: true }), false);
    assert.equal(planner.ack('B', { version: 1, accepted: false, reason: 'out_of_window' }), true);
    const b = planner.status().speakers.find((speaker) => speaker.peerId === 'B')!;
    assert.deepEqual(b, { peerId: 'B', state: 'rejected', delayNanos: 28_851_143, bandGainDb: [0, 0, 0, 0, 0, 0], equalized: false, planVersion: 1, ackedVersion: 0, reason: 'out_of_window' });
    assert.equal(planner.status().coherent, false);
  });

  test('solves are debounced after changes and spaced by the minimum interval', () => {
    const planner = new AcousticPlanner({ debounceNanos: 100, minIntervalNanos: 1_000 });
    assert.equal(planner.dueAt(), undefined);
    planner.addMember('A', 'speaker');
    assert.equal(planner.dueAt(), undefined);
    planner.report('A', reportOf([]), 50);
    assert.equal(planner.dueAt(), 150);
    planner.solve(150);
    assert.equal(planner.dueAt(), undefined);
    planner.report('A', reportOf([]), 200);
    assert.equal(planner.dueAt(), 1_150);
    planner.removeMember('A', 300);
    assert.equal(planner.dueAt(), 1_150);
  });

  test('reports that never pause delay a solve by the minimum interval at most', () => {
    const planner = new AcousticPlanner({ debounceNanos: 100, minIntervalNanos: 1_000 });
    planner.addMember('A', 'speaker');
    for (let at = 50; at <= 1_010; at += 80) planner.report('A', reportOf([]), at);
    assert.equal(planner.dueAt(), 1_050);
    planner.solve(1_050);
    planner.report('A', reportOf([]), 1_060);
    assert.equal(planner.dueAt(), 2_050);
  });

  // Level regulation (§9.4 step 10, P2P §19–§23): far speakers where the host is faint, each heard only by
  // its own microphone, with band levels in their reports.
  function regulatedParty(options: Partial<PlannerOptions> = {}, boxLevels = [104, 104, 104, 104, 104, 104]) {
    const planner = new AcousticPlanner(options);
    planner.addMember('dj', 'host');
    planner.report('dj', reportOf([], window(0)), 0);
    const members: Record<string, { self: number; levels: number[] }> = {
      // A boombox 1.5 m from its phone's microphone, two phones at 1 m.
      box: { self: 4_373_000, levels: boxLevels },
      phone: { self: 300_000, levels: [88, 88, 88, 88, 88, 88] },
      quiet: { self: 300_000, levels: [82, 82, 82, 82, 82, 82] },
    };
    for (const [id, { self, levels }] of Object.entries(members)) {
      planner.addMember(id, 'speaker');
      const observations = Array.from({ length: 6 }, (_, band) => [{ ...faint('dj', 2_400 * MS, band) }, { ...observe(id, self), band }]).flat();
      planner.report(id, { ...reportOf(observations, window(3_000, 300)), bandLevelDb: levels }, 0);
    }
    return { planner, plans: planner.solve(0) };
  }

  test('level regulation: a speaker louder than the party level at its zone edge comes down, per band; timing does not move', () => {
    const { planner, plans } = regulatedParty();
    const { planner: unregulated, plans: neutral } = regulatedParty({ regulate: false });
    // The party level is the typical speaker's own level at its zone's edge (40 m with no neighbour):
    // the phone's 88 dB at 1 m falls 32 dB there.
    assert.ok(Math.abs(planner.partyLevelDb! - (88 - 10 * Math.log10(1 + 40 * 40))) < 0.01, String(planner.partyLevelDb));
    assert.equal(unregulated.partyLevelDb, null);
    // The boombox (104 dB at 1.5 m: 75.5 dB at its edge) comes down to about the party level + 3 dB there
    // (a little over: each dB of cut also costs); the phones, within the dead zone, keep 0 dB.
    const box = plans.get('box')!.bandGainDb as number[];
    for (const gain of box) assert.ok(gain <= -14.5 && gain >= -16.6, JSON.stringify(box));
    assert.ok(box.every((gain) => gain === box[0]), 'one volume, no EQ, for a flat speaker');
    assert.deepEqual(plans.get('phone')!.bandGainDb, [0, 0, 0, 0, 0, 0]);
    assert.deepEqual(plans.get('quiet')!.bandGainDb, [0, 0, 0, 0, 0, 0]);
    // Delays and states are timing's alone.
    assert.deepEqual(delays(plans), delays(neutral));
    assert.deepEqual(states(planner), states(unregulated));
    assert.deepEqual(neutral.get('box')!.bandGainDb, [0, 0, 0, 0, 0, 0]);
  });

  test('level regulation is a six-band EQ: the band that sticks out comes down most, tied to its neighbours', () => {
    // A subwoofer-heavy box: 12 dB more in band 0.
    const { plans } = regulatedParty({}, [116, 104, 104, 104, 104, 104]);
    const box = plans.get('box')!.bandGainDb as number[];
    assert.ok(box[0]! < box[1]! - 6, JSON.stringify(box));
    assert.ok(box[1]! <= box[2]!, JSON.stringify(box));
    // Tied harder (P2P §20's spectral term), the EQ flattens: the volume carries more of the cut.
    const tied = regulatedParty({ levelSmoothing: 10 }, [116, 104, 104, 104, 104, 104]).plans.get('box')!.bandGainDb as number[];
    assert.ok(tied[2]! - tied[0]! < box[2]! - box[0]!, `${JSON.stringify(tied)} vs ${JSON.stringify(box)}`);
  });

  test('level regulation: a set party level, the hearing ceiling at microphones, and gains never above the caps', () => {
    // At a party level of 70 dB nobody's edge is over: only the hearing ceiling acts, at the boombox's
    // phone (104 dB at 1.5 m, 96 dB allowed).
    const loud = regulatedParty({ levelTargetDb: 70 }).plans.get('box')!.bandGainDb as number[];
    for (const gain of loud) assert.ok(gain <= -7.9 && gain > -9, JSON.stringify(loud));
    // A low party level takes everyone down, never below −24 dB and never muted.
    const low = regulatedParty({ levelTargetDb: 30, levelFloorDb: 0 });
    for (const id of ['box', 'phone', 'quiet']) {
      for (const gain of low.plans.get(id)!.bandGainDb) assert.ok(gain !== null && gain >= -24 && gain <= 0, `${id}: ${gain}`);
    }
    assert.ok((low.plans.get('quiet')!.bandGainDb[3] as number) < 0);
  });
});

describe('level regulation, pure parts', () => {
  test('regulateLevels: over the dead zone comes down, under it stays, never above the cap or below −24 dB', () => {
    const point = (index: number, energyDb: number, overDb = 3) => ({ band: 3, overDb, underDb: 6, underWeight: 1, weight: 1, fixed: 0, terms: [{ index, energy: 10 ** (energyDb / 10) }] });
    const caps = [[1, 1, 1, 1, 1, 1], [1, 1, 1, 1, 1, 1], [1, 1, 1, 0.5, 1, 1], [1, 1, 1, 1, 1, 1]];
    const gains = regulateLevels([point(0, 10), point(1, 2), point(2, -20), point(3, 40)], caps, () => true, { smoothing: 0, restraint: 0, sweeps: 200 });
    assert.ok(Math.abs(gains[0]![3]! - -7) < 0.02, String(gains[0]![3]));
    assert.equal(gains[1]![3], 0);
    assert.ok(Math.abs(gains[2]![3]! - 20 * Math.log10(0.5)) < 1e-9, 'stays at its cap');
    assert.equal(gains[3]![3], -24);
    // Bands without a point keep their caps.
    assert.equal(gains[0]![2], 0);
  });

  test('regulateLevels: a point under its dead zone holds up a speaker that is over at another', () => {
    // One speaker, its own point 10 dB over, a neighbour's point 8 dB under where it is the only source.
    const points = [
      { band: 3, overDb: 3, underDb: Number.POSITIVE_INFINITY, underWeight: 0, weight: 1, fixed: 0, terms: [{ index: 0, energy: 10 }] },
      { band: 3, overDb: 3, underDb: 6, underWeight: 1, weight: 1, fixed: 0, terms: [{ index: 0, energy: 10 ** (-8 / 10) }] },
    ];
    const alone = regulateLevels(points.slice(0, 1), [[1, 1, 1, 1, 1, 1]], () => true, { smoothing: 0, restraint: 0, sweeps: 200 });
    const held = regulateLevels(points, [[1, 1, 1, 1, 1, 1]], () => true, { smoothing: 0, restraint: 0, sweeps: 200 });
    assert.ok(Math.abs(alone[0]![3]! - -7) < 0.02);
    // Balanced: (10 + g − 3) = −(−8 + g + 6) → g = −2.5 dB... at most as far as the first wants.
    assert.ok(held[0]![3]! > alone[0]![3]! && Math.abs(held[0]![3]! - -2.5) < 0.05, String(held[0]![3]));
  });

  test('edgeEchoGuard: an arrival that may land 50 ms off the loudest comes 10 dB under it; one in step stays', () => {
    const edge = (sources: Array<[number, number, number, number]>) => [{ band: 3, radiusM: 10, sources: sources.map(([index, energyDb, arrivalMs, distanceM]) => ({ index, energy: 10 ** (energyDb / 10), arrivalNanos: arrivalMs * MS, distanceM })) }];
    const options = { marginDb: 10, echoNanos: 50 * MS, speedOfSound: 343 };
    // 0: its own loudspeaker; 1: 5 dB under, 100 ms off; 2: a friend's phone a metre away, 4 dB under, in
    // step. (A source 20 m away could land up to 58 ms apart along a 10 m edge, so it would be cut.)
    const gains = [[0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]];
    assert.equal(edgeEchoGuard(edge([[0, 80, 0, 0.3], [1, 75, 100, 60], [2, 76, 0.5, 1]]), gains, () => true, options), true);
    assert.ok(Math.abs(gains[1]![3]! - -5.05) < 1e-9, String(gains[1]![3]));
    assert.equal(gains[2]![3], 0);
    assert.equal(gains[0]![3], 0);
    const far = [[0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]];
    edgeEchoGuard(edge([[0, 80, 0, 0.3], [1, 76, 2, 20]]), far, () => true, options);
    assert.ok(Math.abs(far[1]![3]! - -6.05) < 1e-9, String(far[1]![3]));
    // The host cannot come down: the loudest speaker yields under it instead.
    const yielded = [[0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]];
    edgeEchoGuard(edge([[0, 80, 0, 0.3], [1, 75, 400, 600]]), yielded, (index) => index !== 1, options);
    assert.ok(Math.abs(yielded[0]![3]! - -15.05) < 1e-9, String(yielded[0]![3]));
    // 20 dB under the loudest, the host's late copy is no strong echo: nothing moves.
    const quiet = [[0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]];
    assert.equal(edgeEchoGuard(edge([[0, 100, 0, 0.3], [1, 80, 400, 600]]), quiet, (index) => index !== 1, options), false);
  });
});

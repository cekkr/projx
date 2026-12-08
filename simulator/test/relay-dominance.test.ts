import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Observation } from '../src/calibration/run.ts';
import { relayDominance } from '../src/party/relay-dominance.ts';

const BAND = 3;
const SPEED = 343;
const onlyBand = (value: number): Array<number | null> => [null, null, null, value, null, null];

function observation(emitterId: string, distanceM: number, relativeDb = 0, sigmaS = 0.0001): Observation {
  return { emitterId, band: BAND, method: 'one-way', propagationS: distanceM / SPEED, relevance: 10 ** (relativeDb / 20), sigmaS };
}

function fixture(followerDb = 83) {
  return {
    hostId: 'pa',
    delays: new Map([['pa', 0], ['leader', 0.6], ['follower', 0.75]]),
    gains: new Map([['leader', onlyBand(0)], ['follower', onlyBand(0)]]),
    report: {
      assumedTemperatureC: 20,
      observations: { leader: [observation('leader', 1), observation('follower', 20, -25)], follower: [observation('follower', 1)] },
      bandLevelDb: { leader: onlyBand(92), follower: onlyBand(followerDb) },
    },
  };
}

test('a late competitor comes down under the elected leader without moving the base plan', () => {
  const input = fixture();
  const result = relayDominance(input);
  assert.equal(result.gains.get('leader')![BAND], 0);
  const follower = result.gains.get('follower')![BAND]!;
  assert.ok(follower < -3.5 && follower > -5, `unexpected cut ${follower}`);
  assert.equal(result.cutBands, 1);
  assert.equal(result.leaderBands, 1);
  assert.equal(result.resolvedConflicts, 1);
  assert.deepEqual(input.gains.get('follower'), onlyBand(0));
  assert.equal(input.delays.get('follower'), 0.75);
});

test('near coverage protects a quiet follower and reports the unmet dominance target', () => {
  const input = fixture(68);
  const result = relayDominance(input);
  assert.deepEqual(result.gains, input.gains);
  assert.equal(result.conflicts, 1);
  assert.equal(result.resolvedConflicts, 0);
});

test('a cut keeps another microphone’s masked contributor below the mask', () => {
  const base = fixture();
  const report = {
    ...base.report,
    observations: { ...base.report.observations, listener: [observation('follower', 8), observation('pa', 80, -13)] },
    bandLevelDb: { ...base.report.bandLevelDb, listener: onlyBand(80) },
  };
  const dominated = relayDominance({ ...base, report });
  const cut = dominated.gains.get('follower')![BAND]!;
  assert.ok(cut < 0 && cut > -1, `unexpected cut ${cut}`);
  assert.ok(10 ** ((-13 - cut) / 20) < 0.25);
  assert.equal(dominated.resolvedConflicts, 0);
  assert.deepEqual(relayDominance({ ...base, report: { ...report, bandLevelDb: base.report.bandLevelDb } }).gains, base.gains);
});

test('leaders elected at different edges retain their gains even when they conflict', () => {
  const input = fixture(92);
  input.report.observations.follower.push(observation('leader', 20, -25));
  const result = relayDominance(input);
  assert.equal(result.leaderBands, 2);
  assert.equal(result.conflicts, 2);
  assert.equal(result.resolvedConflicts, 0);
  assert.deepEqual(result.gains, input.gains);
});

test('uncertain timing or missing local coverage abstains from a cut', () => {
  const uncertain = fixture();
  uncertain.report.observations.leader[1] = observation('follower', 20, -25, 0.09);
  assert.equal(relayDominance(uncertain).conflicts, 0);
  const missing = fixture();
  missing.report.observations.follower = [];
  assert.equal(relayDominance(missing).cutBands, 0);
});

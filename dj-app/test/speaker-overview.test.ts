import assert from 'node:assert/strict';
import { test } from 'node:test';
import { speakerGroup, speakerHeadline, speakerRank, summarizeSpeakers } from '../src/renderer/ui/speaker-overview.ts';
import { idleStatus, type PartyStatus, type AlignmentState } from '../src/shared/ipc.ts';

function fixture(): PartyStatus {
  const states: AlignmentState[] = ['aligned', 'wavefront', 'late', 'excluded', 'infeasible', 'waiting', 'unmeasured', 'incoherent', 'rejected', 'aligned', 'relay'];
  return { ...idleStatus(), state: 'live', peers: [
    { peerId: 'dj', role: 'host', name: 'DJ' },
    ...states.map((_, i) => ({ peerId: String(i), role: 'speaker' as const, name: `Phone ${i}` })),
    { peerId: 'missing', role: 'speaker', name: 'Not reported' },
  ], alignment: { planner: 'helper', planVersion: 2, coherent: false, maxArrivalSpreadNanos: null,
    speakers: [...states.map((state, i) => ({ peerId: String(i), state, delayNanos: i === 1 ? 2_880_000_000 : 100_000_000,
      planVersion: 2, ackedVersion: i === 9 ? 1 : 2, reason: null })),
    { peerId: 'dj', state: 'aligned', delayNanos: 9_000_000_000, planVersion: 2, ackedVersion: 2, reason: null },
    { peerId: 'departed', state: 'wavefront', delayNanos: 8_000_000_000, planVersion: 2, ackedVersion: 2, reason: null }] } };
}

test('overview accounts for every current speaker and requires plan acknowledgement for readiness', () => {
  assert.deepEqual(summarizeSpeakers(fixture()), { counts: {
    ready: 3, equalized: 0, covered: 1, excluded: 1, cannotAlign: 1, waiting: 4, outOfSync: 1, rejected: 1,
  }, longestDelayNanos: 2_880_000_000 });
});

test('missing alignment is waiting; inactive parties and departed members clear the overview', () => {
  const status = fixture();
  status.alignment = null;
  assert.equal(summarizeSpeakers(status).counts.waiting, 12);
  assert.equal(summarizeSpeakers(status).longestDelayNanos, null);
  status.peers = [];
  assert.deepEqual(summarizeSpeakers(status), summarizeSpeakers(idleStatus()));
  for (const state of ['idle', 'starting', 'stopping', 'error'] as const) {
    assert.deepEqual(summarizeSpeakers({ ...fixture(), state }), summarizeSpeakers(idleStatus()));
  }
});

test('the longest planned delay ignores stale delays for silent speakers and handles null and zero', () => {
  const status = fixture();
  status.alignment!.speakers.forEach((speaker) => { speaker.delayNanos = speaker.state === 'aligned' || speaker.state === 'wavefront' || speaker.state === 'relay' ? null : 10_000_000_000; });
  assert.equal(summarizeSpeakers(status).longestDelayNanos, null);
  status.alignment!.speakers[0]!.delayNanos = 0;
  assert.equal(summarizeSpeakers(status).longestDelayNanos, 0);
});

test('festival scale preserves total counts as members join and leave', () => {
  const status = fixture();
  status.peers = Array.from({ length: 130 }, (_, i) => ({ peerId: String(i), role: 'speaker', name: `Phone ${i}` }));
  assert.equal(Object.values(summarizeSpeakers(status).counts).reduce((a, b) => a + b, 0), 130);
  status.peers.pop();
  assert.equal(Object.values(summarizeSpeakers(status).counts).reduce((a, b) => a + b, 0), 129);
});


test('equalized readiness requires an acknowledged playing plan and ignores silent, departed and host entries', () => {
  const status = fixture();
  for (const entry of status.alignment!.speakers) entry.equalized = true;
  const summary = summarizeSpeakers(status);
  assert.equal(summary.counts.equalized, 3);
  assert.equal(summary.counts.ready, 0);
  assert.equal(summary.counts.waiting, 4);
  assert.equal(Object.values(summary.counts).reduce((a, b) => a + b, 0), 12);
  status.alignment!.speakers[0]!.equalized = false;
  assert.equal(summarizeSpeakers(status).counts.ready, 1);
});

test('the headline counts ready speakers out of all and the ones needing attention', () => {
  const summary = summarizeSpeakers(fixture());
  assert.deepEqual(speakerHeadline(summary.counts), { ready: '3 of 12 speakers ready to play', attention: '4 need attention' });
  assert.equal(speakerHeadline(summarizeSpeakers(idleStatus()).counts), null);
  const one = { ...summarizeSpeakers(idleStatus()).counts, rejected: 1 };
  assert.deepEqual(speakerHeadline(one), { ready: '0 of 1 speaker ready to play', attention: '1 needs attention' });
});

test('the speaker list puts refused, then silenced, then pending speakers first', () => {
  const entry = (state: AlignmentState, ackedVersion = 1) => ({ peerId: 'x', state, delayNanos: 0, planVersion: 1, ackedVersion, reason: null });
  const order = [entry('rejected'), entry('incoherent'), entry('relay', 0), entry('aligned'), entry('late')].map(speakerRank);
  assert.deepEqual(order, [0, 1, 2, 3, 4]);
  assert.equal(speakerRank(undefined), 2);
  assert.equal(speakerGroup(entry('wavefront', 0)), 'waiting');
});

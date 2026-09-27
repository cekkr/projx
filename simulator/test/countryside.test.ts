// The countryside (200 devices over 3 km) and the relay field (P2P §57), planned in process.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COUNTRYSIDE_PLANNERS, countrysideRound, planCountryside } from '../src/results/countryside.ts';
import { distanceFromPa } from '../src/transport/compare.ts';
import { COUNTRYSIDE_PHONES, COUNTRYSIDE_SPEAKERS } from '../src/world/countryside.ts';

const { scene, report } = countrysideRound();
const phones = scene.devices.filter((device) => device.kind === 'phone');
const [before, relay] = COUNTRYSIDE_PLANNERS.map(([label, options]) => planCountryside(scene, report, label, options));

test('the countryside: 200 devices over 3 km, 30 on guests\' loudspeakers, calibrated per band', () => {
  assert.equal(scene.devices.length, 200);
  assert.equal(phones.length, COUNTRYSIDE_PHONES);
  assert.equal(scene.devices.filter((device) => device.external).length, COUNTRYSIDE_SPEAKERS);
  const farthest = Math.max(...phones.map((phone) => distanceFromPa(scene, phone.id)));
  assert.ok(farthest > 2_900 && farthest < 3_200, `${farthest} m`);
  // Per band: the PA's treble does not carry as far as its bass.
  const far = phones.filter((phone) => distanceFromPa(scene, phone.id) > 2_000);
  const bandsOfPa = (id: string) => new Set(report.observations[id]!.filter((entry) => entry.emitterId === 'pa').map((entry) => entry.band));
  assert.ok(far.every((phone) => !bandsOfPa(phone.id).has(5)), 'no PA treble 2 km out');
  assert.ok(far.some((phone) => bandsOfPa(phone.id).has(0)), 'the PA\'s bass carries');
  // Behind the hills the PA is not found at all: those phones report it inaudible.
  assert.ok((report.hostInaudible ?? []).length > 0 && (report.hostInaudible ?? []).every((id) => bandsOfPa(id).size === 0));
});

test('the relay field: zero at the DJ, the PA\'s wavefront to the plateau, then relayed around 0.6 s, at most 1.5 s', () => {
  const delayOf = (id: string) => relay!.plan.delays.get(id);
  const stateOf = (id: string) => relay!.states.get(id);
  // The DJ zone: the PA plays at once and the phones around it are covered.
  assert.equal(relay!.plan.delays.get('pa'), 0);
  assert.ok(phones.filter((phone) => distanceFromPa(scene, phone.id) < 100).every((phone) => ['late', 'unmeasured'].includes(stateOf(phone.id)!)));
  const window = (id: string) => relay!.plan.run.devices.find((entry) => entry.deviceId === id)!.minDelayS ?? 0;
  for (const phone of phones) {
    const delay = delayOf(phone.id);
    if (delay !== undefined) assert.ok(delay <= Math.max(1.5, window(phone.id)) + 1e-9, `${phone.id} ${delay}`);
  }
  // Far out, beyond the ridge, phones relay near the plateau instead of being over the 3 s budget.
  const far = phones.filter((phone) => distanceFromPa(scene, phone.id) > 1_500);
  const relayed = far.filter((phone) => stateOf(phone.id) === 'relay');
  assert.ok(relayed.length >= 0.85 * far.length, `${relayed.length} of ${far.length} relay`);
  const delays = relayed.map((phone) => delayOf(phone.id)!).sort((a, b) => a - b);
  const median = delays[delays.length >> 1]!;
  assert.ok(median > 0.55 && median < 0.8, `median ${median} s`);
  // Before, the same phones were over the budget or excluded.
  assert.ok(far.filter((phone) => before!.plan.delays.has(phone.id)).length < 0.2 * far.length);
});

test('speakers are lowered per band rather than excluded (P2P §57.4)', () => {
  const count = (p: typeof relay, state: string) => phones.filter((phone) => p!.states.get(phone.id) === state).length;
  const playing = (p: typeof relay) => phones.filter((phone) => p!.plan.delays.has(phone.id)).length;
  assert.ok(count(relay, 'excluded') <= 15 && count(before, 'excluded') >= 50, `${count(relay, 'excluded')} vs ${count(before, 'excluded')} excluded`);
  assert.ok(playing(relay) >= 3 * playing(before), `${playing(relay)} vs ${playing(before)} playing`);
  // Every gain is hearing-safe: at most 0 dB, at least −24 dB, or muted.
  for (const gains of relay!.plan.gains.values()) {
    assert.ok(gains.every((gain) => gain === null || (gain <= 0 && gain >= -24)), JSON.stringify(gains));
  }
  // All but at most one of the guests' loudspeakers play.
  const external = scene.devices.filter((device) => device.external);
  assert.ok(external.filter((device) => relay!.plan.delays.has(device.id)).length >= external.length - 1);
});

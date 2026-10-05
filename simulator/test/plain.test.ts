// The plain (500 speakers within 1 km of a centre stage, every power and volume) and level regulation
// (PROTOCOL §9.4 step 10, P2P §19–§23) planned in process: what it changes, and what it must not.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capabilitiesOf } from '../src/party/alignment.ts';
import { planCountryside } from '../src/results/countryside.ts';
import { PLAIN_PLANNERS, plainRound, zoneEdges } from '../src/results/plain.ts';
import { distanceFromPa } from '../src/transport/compare.ts';
import { PLAIN_GUEST_SPEAKERS, PLAIN_PHONES, PLAIN_RANGE_M } from '../src/world/plain.ts';
import { sumDb } from '../src/world/scene.ts';

const { scene, report } = plainRound();
const phones = scene.devices.filter((device) => device.kind === 'phone');
const [none, regulated] = PLAIN_PLANNERS.map(([label, options]) => planCountryside(scene, report, label, options));
const median = (values: number[]) => {
  const finite = values.filter(Number.isFinite).sort((a, b) => a - b);
  return finite[finite.length >> 1] ?? NaN;
};
const mid = (bands: readonly number[]) => sumDb([bands[2]!, bands[3]!]) - 3.01;

test('the plain: 500 speakers within 1 km of the stage, 220 on guests\' loudspeakers, every volume', () => {
  assert.equal(phones.length, PLAIN_PHONES);
  assert.equal(scene.devices.length, PLAIN_PHONES + 2);
  assert.equal(phones.filter((device) => device.external).length, PLAIN_GUEST_SPEAKERS);
  const distances = phones.map((phone) => distanceFromPa(scene, phone.id));
  assert.ok(Math.max(...distances) <= PLAIN_RANGE_M && Math.max(...distances) > 950);
  // Scattered: most of the speakers past 500 m, in every quadrant.
  assert.ok(distances.filter((d) => d > 500).length > PLAIN_PHONES / 2);
  for (const [sx, sy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    assert.ok(phones.filter((phone) => Math.sign(phone.x) === sx && Math.sign(phone.y) === sy).length >= 90);
  }
  // Every kind, at its owner's volume; phones at theirs.
  const kinds = new Set(phones.flatMap((phone) => (phone.external ? [phone.external.model] : [])));
  assert.deepEqual([...kinds].sort(), ['bt-360', 'bt-mini', 'bt-party', 'column', 'pa-top', 'subwoofer']);
  assert.ok(new Set(phones.filter((phone) => !phone.external).map((phone) => phone.programLevelDb)).size >= 4);
  // Every report carries band levels (PROTOCOL §9.3).
  assert.ok(phones.every((phone) => report.bandLevelDb?.[phone.id]?.some((level) => level !== null)));
});

test('level regulation moves no delay and no state, and never plays a band louder', () => {
  assert.deepEqual([...regulated!.plan.delays].sort(), [...none!.plan.delays].sort());
  assert.deepEqual([...regulated!.states].sort(), [...none!.states].sort());
  assert.ok(regulated!.plan.partyLevelDb !== null && regulated!.plan.partyLevelDb >= 50 && regulated!.plan.partyLevelDb <= 93);
  let cut = 0;
  for (const [id, gains] of regulated!.plan.gains) {
    const before = none!.plan.gains.get(id)!;
    gains.forEach((gain, band) => {
      assert.ok(gain === null || (gain <= 0 && gain >= -24), `${id} band ${band}: ${gain}`);
      if (before[band] === null) assert.equal(gain, null, `${id} band ${band} unmuted`);
      else if (gain !== null) assert.ok(gain <= before[band]! + 1e-9, `${id} band ${band}: ${gain} over ${before[band]}`);
      if (gain !== null && before[band] !== null && gain < before[band]! - 0.95) cut++;
    });
  }
  assert.ok(cut >= 100, `${cut} bands regulated`);
});

test('level regulation brings the loudest speakers towards the party level at their zone edge, per band', () => {
  const [before, after] = [zoneEdges(scene, none!.playback), zoneEdges(scene, regulated!.playback)];
  const edgeOf = (edges: Map<string, number[]>, model: string) =>
    median(phones.filter((phone) => phone.external?.model === model && edges.has(phone.id)).map((phone) => mid(edges.get(phone.id)!)));
  // PA tops and columns come down several dB at their zone's edge; boomboxes come down into the dead zone
  // over the party level (+3 dB); phones on their own barely move.
  const party = regulated!.plan.partyLevelDb!;
  assert.ok(edgeOf(after, 'pa-top') < edgeOf(before, 'pa-top') - 6, `PA tops ${edgeOf(before, 'pa-top')} → ${edgeOf(after, 'pa-top')}`);
  assert.ok(edgeOf(after, 'column') < edgeOf(before, 'column') - 6, `columns ${edgeOf(before, 'column')} → ${edgeOf(after, 'column')}`);
  assert.ok(edgeOf(after, 'bt-party') < edgeOf(before, 'bt-party') - 1 && edgeOf(after, 'bt-party') <= party + 3,
    `boomboxes ${edgeOf(before, 'bt-party')} → ${edgeOf(after, 'bt-party')} (party level ${party})`);
  const own = (edges: Map<string, number[]>) => median(phones.filter((phone) => !phone.external && edges.has(phone.id)).map((phone) => mid(edges.get(phone.id)!)));
  assert.ok(Math.abs(own(after) - own(before)) < 2, `phones ${own(before)} → ${own(after)}`);
  // The six bands come closer together where they were furthest apart (the EQ).
  const spread = (edges: Map<string, number[]>) => [...edges.values()].map((bands) => {
    const heard = bands.slice(1).filter(Number.isFinite);
    return heard.length ? Math.max(...heard) - Math.min(...heard) : NaN;
  }).filter(Number.isFinite).sort((a, b) => a - b);
  const p90 = (values: number[]) => values[Math.floor(0.9 * values.length)]!;
  assert.ok(p90(spread(after)) < p90(spread(before)) - 1, `band spread ${p90(spread(before))} → ${p90(spread(after))}`);
  // A regulated loudspeaker keeps an EQ, not a notch: no band of a playing speaker below −24 dB but muted.
  for (const phone of phones.filter((device) => regulated!.plan.gains.has(device.id))) {
    const bands = capabilitiesOf(phone, 0).bands;
    assert.ok(regulated!.plan.gains.get(phone.id)!.some((gain, band) => bands[band] && gain !== null), `${phone.id} keeps a band`);
  }
});

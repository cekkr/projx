// The channel field (docs/PROTOCOL.md §11, P2P §60): places from the host's two sides, the mixes, their
// safety and wire format, and the planner step that publishes them.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import {
  acceptPlan,
  AcousticPlanner,
  assignChannels,
  candidateMixes,
  CHANNELS,
  channelDelays,
  channelImage,
  downmix,
  facing,
  fitStageWidth,
  isChannelMix,
  parseAcousticReport,
  parseAcousticStatus,
  parseSpeakerPlan,
  placeMembers,
  placeOf,
  seenFrom,
  stageContributions,
  type AcousticReport,
  type ChannelLayout,
  type ChannelSource,
  type HostSides,
} from '../src/spatial/index.ts';

const ALL_BANDS = [true, true, true, true, true, true];
const SPEED = 343;
const nanos = (metres: number) => Math.round((metres / SPEED) * 1e9);
const sidesAt = (x: number, y: number, stageM: number): HostSides => ({
  leftNanos: nanos(Math.hypot(x + stageM / 2, y)), rightNanos: nanos(Math.hypot(x - stageM / 2, y)), sigmaNanos: 20_000,
});

function hear(layout: ChannelLayout, sources: ChannelSource[], mixes: number[][], host: { power: number; stageM: number }, x: number, y: number) {
  const [fx, fy] = facing(x, y);
  return channelImage(layout, [
    ...stageContributions(layout, x, y, host),
    ...sources.map((source, index) => ({ ...seenFrom(x, y, fx, fy, source.x, source.y, source.power), mix: mixes[index]! })),
  ]);
}

describe('channel layouts and mixes', () => {
  test('every mix a planner can choose stays inside the program peak', () => {
    for (const layout of ['stereo', 'surround'] as const) {
      const candidates = candidateMixes(layout);
      assert.equal(candidates.length, layout === 'stereo' ? 7 : 19);
      for (const mix of candidates) {
        assert.equal(mix.length, CHANNELS[layout].length);
        assert.ok(isChannelMix(mix), `${layout} ${mix}`);
        // Nearly the whole peak is used, so choosing channels costs no loudness on correlated music.
        assert.ok(mix.reduce((sum, gain) => sum + gain, 0) > 0.99, `${layout} ${mix}`);
      }
    }
    assert.deepEqual(downmix('mono'), [1]);
    assert.deepEqual(downmix('stereo'), [0.5, 0.5]);
  });

  test('each channel rides the front of its own side of the stage', () => {
    const sides = { leftNanos: 100_000_000, rightNanos: 104_000_000, sigmaNanos: 1 };
    // On the left, the left loudspeaker's sound passes 2 ms before the middle and the right's 2 ms after.
    assert.deepEqual(channelDelays('stereo', sides), [-2_000_000, 2_000_000]);
    assert.deepEqual(channelDelays('surround', sides), [-2_000_000, 2_000_000, 0, 0, -2_000_000, 2_000_000]);
    assert.deepEqual(channelDelays('stereo', { leftNanos: 90_000_000, rightNanos: 0, sigmaNanos: 1 }), [20_000_000, -20_000_000]);
    assert.deepEqual(channelDelays('mono', sides), [0]);
  });
});

describe('places in the stage frame', () => {
  test('two arrival times give the side and the distance', () => {
    for (const [x, y] of [[-30, 40], [0, 100], [55, 12], [3, 0]] as const) {
      const place = placeOf(sidesAt(x, y, 8), 8);
      assert.ok(Math.hypot(place.x - x, place.y - y) < 0.05, `${x},${y} → ${place.x},${place.y}`);
    }
  });

  test('the stage width comes from the distances between phones, not from a user', () => {
    const at = [[-25, 30], [-5, 42], [18, 25], [40, 60], [10, 80]] as const;
    for (const width of [3, 8, 14]) {
      const sides = at.map(([x, y]) => sidesAt(x, y, width));
      const pairs = at.flatMap(([x, y], a) => at.slice(a + 1).map(([u, v], offset) => ({ a, b: a + 1 + offset, distanceM: Math.hypot(x - u, y - v) })));
      const fitted = fitStageWidth(sides, pairs);
      assert.ok(Math.abs(fitted / width - 1) < 0.03, `${width} m read as ${fitted}`);
    }
    // No pair to learn from: the default, or wider when a phone hears more difference than it allows.
    assert.equal(fitStageWidth([sidesAt(0, 50, 8)], []), 6);
    assert.ok(fitStageWidth([sidesAt(300, 1, 20)], []) > 19);
  });

  test('neighbours tell the front of the stage from the back, and an isolated group is taken to be in front', () => {
    const stageM = 8;
    // A crowd around the side of the stage, sparse enough that only near neighbours hear each other.
    const crowd: Array<[number, number]> = [];
    for (let y = -50; y <= 50; y += 10) for (const x of [15, 25, 35]) crowd.push([x + (y % 20) / 10, y + 1]);
    // A pair behind the stage that hears nobody else.
    const everyone = [...crowd, [-60, -20], [-66, -20]] as Array<[number, number]>;
    const sides = everyone.map(([x, y]): HostSides => ({
      leftNanos: Math.round(Math.hypot(x + stageM / 2, y) / 343 * 1e9),
      rightNanos: Math.round(Math.hypot(x - stageM / 2, y) / 343 * 1e9),
      sigmaNanos: 80_000,
    }));
    const pairs = everyone.flatMap(([ax, ay], a) => everyone.flatMap(([bx, by], b) => {
      const distanceM = Math.hypot(ax - bx, ay - by);
      return b > a && distanceM < 23 ? [{ a, b, distanceM }] : [];
    }));
    const places = placeMembers(sides, pairs, stageM);
    crowd.forEach(([x, y], index) => {
      const place = places[index]!;
      assert.ok(Math.hypot(place.x - x, place.y - y) < 3, `${x},${y} placed at ${place.x.toFixed(1)},${place.y.toFixed(1)}`);
    });
    for (const place of places.slice(crowd.length)) {
      assert.ok(place!.x < -55 && Math.abs(place!.y - 20) < 3, 'the ambiguous pair keeps its side and stands in front');
    }
    // Nobody to compare with: an uncertain side gives no place, and a member without times never has one.
    assert.deepEqual(placeMembers([{ leftNanos: 3e9, rightNanos: 3e9, sigmaNanos: 1e6 }, undefined], [], stageM), [undefined, undefined]);
  });
});

describe('the channel field', () => {
  const host = { power: 10 ** 9, stageM: 8 };

  test('a pair across the stage plays left on the left and right on the right', () => {
    const sources: ChannelSource[] = [{ x: -8, y: 200, power: 10 ** 8.8 }, { x: 8, y: 200, power: 10 ** 8.8 }];
    const [left, right] = assignChannels('stereo', sources, host);
    assert.ok(left![0]! > left![1]!, `${left}`);
    assert.ok(right![1]! > right![0]!, `${right}`);
    const between = hear('stereo', sources, [left!, right!], host, 0, 200);
    assert.ok(between.image > 0.2 && between.weakestDb > -3, JSON.stringify(between));
    // Mirrored places, mirrored mixes.
    const mirrored = assignChannels('stereo', [sources[1]!, sources[0]!], host);
    assert.deepEqual(mirrored, [right, left]);
  });

  test('surround puts the surrounds behind a listener facing the stage', () => {
    const ring = [-30, 30, -110, 110].map((degrees): ChannelSource => {
      const angle = (degrees * Math.PI) / 180;
      return { x: 10 * Math.sin(angle), y: 200 - 10 * Math.cos(angle), power: 10 ** 8.8 };
    });
    const mixes = assignChannels('surround', ring, host);
    const ofChannel = (name: string) => CHANNELS.surround.indexOf(name);
    const back = (mix: number[]) => mix[ofChannel('Ls')]! + mix[ofChannel('Rs')]!;
    assert.ok(back(mixes[2]!) + back(mixes[3]!) > back(mixes[0]!) + back(mixes[1]!), JSON.stringify(mixes));
    assert.ok(hear('surround', ring, mixes, host, 0, 200).image > 0.1);
    // Every loudspeaker keeps the LFE's share: it may be the only one near a listener.
    const lfe = ofChannel('LFE');
    assert.ok(mixes.every((mix) => mix[lfe] === downmix('surround')[lfe]));
  });

  test('over a crowd nobody loses a channel, few are mirrored, and a side split does neither', () => {
    const sources: ChannelSource[] = [];
    for (let i = -5; i <= 5; i++) for (let j = 1; j <= 6; j++) sources.push({ x: i * 13 + (j % 3) * 3, y: j * 14 + (i % 2) * 4, power: 10 ** 8.8 });
    const planned = assignChannels('stereo', sources, host);
    assert.deepEqual(assignChannels('stereo', sources, host), planned);
    const split = sources.map(({ x }) => (x < 0 ? [1, 0] : [0, 1]));
    const field = (mixes: number[][]) => {
      const points: ReturnType<typeof channelImage>[] = [];
      for (let x = -60; x <= 60; x += 4) for (let y = 14; y <= 84; y += 4) points.push(hear('stereo', sources, mixes, host, x + 0.5, y + 0.5));
      const share = (test: (point: (typeof points)[number]) => boolean) => points.filter(test).length / points.length;
      return { mirrored: share(({ image }) => image < -0.05), missing: share(({ weakestDb }) => weakestDb < -6), mean: points.reduce((sum, { image }) => sum + image, 0) / points.length };
    };
    const [good, mono, naive] = [field(planned), field(sources.map(() => downmix('stereo'))), field(split)];
    assert.ok(good.mirrored <= 0.05 && good.missing <= 0.03, JSON.stringify(good));
    assert.ok(good.mean > 2 * mono.mean, `${good.mean} against ${mono.mean} in mono`);
    assert.ok(naive.missing > 0.4, JSON.stringify(naive));
  });

  test('a settled field stays, and a speaker on the lighter program keeps the downmix', () => {
    const sources: ChannelSource[] = [[-8, 200], [8, 200], [-9, 230], [9, 230]].map(([x, y]) => ({ x: x!, y: y!, power: 10 ** 8.8 }));
    const first = assignChannels('stereo', sources, host);
    const nudged = sources.map((source, index) => ({ ...source, x: source.x + 0.2, previous: first[index]! }));
    assert.deepEqual(assignChannels('stereo', nudged, host), first);
    const fixed = assignChannels('stereo', sources.map((source, index) => ({ ...source, fixed: index === 0 })), host);
    assert.deepEqual(fixed[0], [0.5, 0.5]);
  });
});

describe('channel fields on the wire', () => {
  const plan = { version: 1, delayNanos: 0, bandGainDb: [0, 0, 0, 0, 0, 0], bandDelayNanos: [0, 0, 0, 0, 0, 0] };
  const capabilities = { delayWindow: { minNanos: 0, maxNanos: 1e9 }, bands: ALL_BANDS, maxBandSpreadNanos: 0 };

  test('the shared channel mixes', () => {
    const list = (text: string) => (text === '-' ? undefined : text.split(',').map((value) => (Number.isNaN(Number(value)) ? value : Number(value))));
    const rows = readFileSync(new URL('../../docs/channel-mix-vectors.tsv', import.meta.url), 'utf8').trimEnd().split('\n').slice(1);
    assert.equal(rows.length, 18);
    for (const row of rows) {
      const [name, gains, delays, expected] = row.split('\t') as [string, string, string, string];
      const parsed = parseSpeakerPlan({ ...plan, ...(list(gains) ? { channelGain: list(gains) } : {}), ...(list(delays) ? { channelDelayNanos: list(delays) } : {}) });
      const result = parsed.ok ? acceptPlan(parsed.value, 0, capabilities) ?? 'accept' : 'bad_plan';
      assert.equal(result, expected, name);
    }
    // A plan without a mix still parses to exactly the old shape.
    assert.deepEqual(parseSpeakerPlan(plan), { ok: true, value: plan });
  });

  test('reports carry the layout and the two sides, and nothing invalid', () => {
    const report = { delayWindow: { minNanos: 0, maxNanos: 0 }, bands: ALL_BANDS, maxBandSpreadNanos: 0, observations: [] };
    const hostSides = { leftNanos: 1, rightNanos: 2, sigmaNanos: 3 };
    assert.deepEqual(parseAcousticReport({ ...report, channelLayout: 'surround', hostSides: { ...hostSides, extra: 1 } }), { ok: true, value: { ...report, channelLayout: 'surround', hostSides } });
    for (const bad of [{ channelLayout: 'atmos' }, { hostSides: null }, { hostSides: { leftNanos: 1, rightNanos: 2 } }, { hostSides: { ...hostSides, leftNanos: -1 } }, { hostSides: { ...hostSides, rightNanos: 1.5 } }]) {
      assert.equal(parseAcousticReport({ ...report, ...bad }).ok, false, JSON.stringify(bad));
    }
    const speaker = { peerId: 'p', state: 'aligned', delayNanos: 0, planVersion: 1, ackedVersion: 1, reason: null };
    const status = (channelGain: unknown) => parseAcousticStatus({ planVersion: 1, coherent: true, maxArrivalSpreadNanos: null, speakers: [{ ...speaker, channelGain }] });
    assert.ok(status([1, 0]).ok);
    for (const bad of [[1], [0.9, 0.9], ['1', 0], 'L']) assert.equal(status(bad).ok, false, JSON.stringify(bad));
  });
});

describe('the planner publishes the channel field', () => {
  const stageM = 8;
  const places = new Map<string, readonly [number, number]>([['a', [-9, 60]], ['b', [9, 60]], ['c', [-10, 90]], ['d', [10, 90]]]);
  const reportOf = (id: string, sides: boolean): AcousticReport => {
    const [x, y] = places.get(id)!;
    return {
      delayWindow: { minNanos: 0, maxNanos: 3e9 }, bands: ALL_BANDS, maxBandSpreadNanos: 0,
      bandLevelDb: [80, 80, 80, 80, 80, 80],
      observations: [
        { peerId: 'pa', band: 3, propagationNanos: nanos(Math.hypot(x, y)), sigmaNanos: 50_000, ageNanos: 0, relevance: 0.1 },
        ...[...places].map(([peerId, [u, v]]) => ({
          peerId, band: 3, propagationNanos: nanos(Math.hypot(x - u, y - v)), sigmaNanos: 50_000, ageNanos: 0,
          relevance: peerId === id ? 1 : 0.05,
        })),
      ],
      ...(sides ? { hostSides: sidesAt(x, y, stageM) } : {}),
    };
  };
  const solve = (layout: ChannelLayout | undefined, without: string[] = []) => {
    const planner = new AcousticPlanner();
    planner.addMember('pa', 'host');
    planner.report('pa', { delayWindow: { minNanos: 0, maxNanos: 0 }, bands: ALL_BANDS, maxBandSpreadNanos: 0, observations: [], ...(layout ? { channelLayout: layout } : {}) }, 0);
    for (const id of places.keys()) {
      planner.addMember(id, 'speaker');
      planner.report(id, reportOf(id, !without.includes(id)), 0);
    }
    return { planner, plans: planner.solve(0) };
  };

  test('stereo: left speakers lean left, right ones right, each channel on its own front', () => {
    const mono = solve(undefined).plans;
    const { planner, plans } = solve('stereo');
    assert.equal(plans.size, mono.size);
    for (const [id, plan] of plans) {
      const { channelGain, channelDelayNanos, ...rest } = plan;
      // The channel field moves neither the delay nor a band gain.
      assert.deepEqual(rest, mono.get(id), id);
      if (id === 'pa') {
        assert.equal(channelGain, undefined);
        continue;
      }
      const left = places.get(id)![0] < 0;
      assert.ok(isChannelMix(channelGain!));
      assert.ok(left ? channelGain![0]! >= channelGain![1]! : channelGain![1]! >= channelGain![0]!, `${id} ${channelGain}`);
      assert.equal(Math.sign(channelDelayNanos![0]!), left ? -1 : 1, id);
      assert.equal(channelDelayNanos![0], -channelDelayNanos![1]!);
      assert.equal(acceptPlan(plan, 0, reportOf(id, true)), undefined);
    }
    assert.ok([...plans.values()].some((plan) => plan.channelGain && plan.channelGain[0] !== plan.channelGain[1]));
    const status = planner.status();
    assert.ok(parseAcousticStatus(status).ok);
    assert.deepEqual(status.speakers.find(({ peerId }) => peerId === 'a')!.channelGain, plans.get('a')!.channelGain);
    // Nothing changed: nothing is sent again.
    for (const id of places.keys()) planner.report(id, reportOf(id, true), 60e9);
    assert.equal(planner.solve(60e9).size, 0);
  });

  test('a mono party and a member that cannot time the sides keep the downmix', () => {
    assert.ok([...solve('mono').plans.values()].every((plan) => plan.channelGain === undefined && plan.channelDelayNanos === undefined));
    const { plans } = solve('surround', ['b']);
    assert.equal(plans.get('b')!.channelGain, undefined);
    assert.equal(plans.get('a')!.channelGain!.length, 6);
  });
});

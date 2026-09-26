import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createPartySource, describePlayer, normalizeSnapshot } from '../www/js/party.js';
import { createPreviewParty } from '../www/js/preview-party.js';

const near = { sessionCode: 'K7M2QX', name: 'Near', speakerCount: 3, distanceMeters: 20, reachable: true };
const second = { sessionCode: 'W4RH9S', name: 'Second', speakerCount: 1, distanceMeters: 90, reachable: true };
const far = { sessionCode: 'B3ACH2', name: 'Far', speakerCount: 9, distanceMeters: 700, reachable: false };

function snapshot(overrides = {}) {
  return normalizeSnapshot({ location: 'ready', sets: [], joined: null, ...overrides });
}

describe('describePlayer', () => {
  test('auto-joins the nearest party in reach', () => {
    assert.deepEqual(describePlayer(snapshot({ sets: [far, near, second] })), { phase: 'nearby', autoJoinCode: 'K7M2QX' });
  });

  test('skips parties the user left, and stops when auto-join is off', () => {
    const state = snapshot({ sets: [near, second] });
    assert.equal(describePlayer(state, { declined: new Set(['K7M2QX']) }).autoJoinCode, 'W4RH9S');
    assert.deepEqual(describePlayer(state, { autoJoin: false }), { phase: 'nearby', autoJoinCode: null });
  });

  test('never auto-joins a party out of reach', () => {
    assert.deepEqual(describePlayer(snapshot({ sets: [far] })), { phase: 'out_of_reach', autoJoinCode: null });
  });

  test('a joined party wins over every other state', () => {
    const state = snapshot({ location: 'denied', sets: [near], joined: { ...near, sync: 'in_sync' } });
    assert.deepEqual(describePlayer(state), { phase: 'joined', autoJoinCode: null });
  });

  test('location and empty states', () => {
    assert.equal(describePlayer(snapshot({ location: 'searching' })).phase, 'locating');
    assert.equal(describePlayer(snapshot({ location: 'denied' })).phase, 'location_off');
    assert.equal(describePlayer(snapshot({ location: 'unavailable' })).phase, 'location_off');
    assert.equal(describePlayer(snapshot()).phase, 'none');
  });
});

describe('normalizeSnapshot', () => {
  test('drops malformed entries and fills defaults', () => {
    const result = normalizeSnapshot({
      location: 'teleporting',
      sets: [null, { name: 'no code' }, { sessionCode: 'K7M2QX', name: '  ', speakerCount: 'x', distanceMeters: NaN, reachable: 'yes' }],
      joined: { sessionCode: 'K7M2QX', sync: 'weird' },
    });
    assert.deepEqual(result, {
      location: 'unavailable',
      sets: [{ sessionCode: 'K7M2QX', name: 'Unnamed party', speakerCount: 0, distanceMeters: null, reachable: false }],
      joined: { sessionCode: 'K7M2QX', name: 'Unnamed party', speakerCount: 0, distanceMeters: null, reachable: false, sync: 'joining' },
    });
    assert.deepEqual(normalizeSnapshot(undefined), { location: 'unavailable', sets: [], joined: null });
  });
});

describe('createPartySource', () => {
  for (const platform of ['ios', 'android']) test(`uses the bridge inside ${platform}`, async () => {
    const calls = [];
    const bridge = {
      platform,
      async call(method, params) {
        calls.push([method, params]);
        return method === 'party.nearby' ? { location: 'ready', sets: [near], joined: null } : {};
      },
    };
    const source = createPartySource(bridge);
    assert.equal(source.preview, false);
    assert.deepEqual((await source.nearby()).sets, [near]);
    await source.join('K7M2QX');
    await source.leave();
    assert.deepEqual(calls, [['party.nearby', undefined], ['party.join', { sessionCode: 'K7M2QX' }], ['party.leave', undefined]]);
  });

  for (const platform of ['ios', 'android']) test(`${platform} discovery does not fall back to simulated data`, async () => {
    const source = createPartySource({ platform, call: async () => { throw Object.assign(new Error('Coming soon'), { code: 'unknown_method' }); } });
    assert.equal(source.preview, false);
    await assert.rejects(source.nearby(), (error) => error.code === 'unknown_method');
  });

  test('uses simulated parties in a desktop browser', () => {
    assert.equal(createPartySource({ platform: 'browser' }).preview, true);
  });
});

describe('preview party', () => {
  test('locates, then joins and reaches sync', async () => {
    let time = 0;
    const preview = createPreviewParty({ now: () => time });
    assert.equal((await preview.nearby()).location, 'searching');
    time = 2_000;
    const found = await preview.nearby();
    assert.equal(describePlayer(normalizeSnapshot(found)).autoJoinCode, 'K7M2QX');
    await preview.join('k7m2qx');
    assert.equal((await preview.nearby()).joined.sync, 'joining');
    time = 10_000;
    assert.equal((await preview.nearby()).joined.sync, 'in_sync');
    await preview.leave();
    assert.equal((await preview.nearby()).joined, null);
    await assert.rejects(preview.join('ZZZZZZ'), (error) => error.code === 'session_not_found');
  });
});

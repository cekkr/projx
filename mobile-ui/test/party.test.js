import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createPartySource, describePlayer, normalizePartyCode, normalizeSnapshot } from '../www/js/party.js';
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

  test('keeps the silent sync states', () => {
    for (const sync of ['covered', 'standby', 'no_signal']) {
      assert.equal(normalizeSnapshot({ location: 'ready', sets: [], joined: { ...near, sync } }).joined.sync, sync);
    }
  });

  test('details: keeps known facts, nulls out-of-range values, and drops unknown fields', () => {
    const joined = normalizeSnapshot({ location: 'ready', sets: [], joined: { ...near, sync: 'in_sync', details: {
      playback: { afterStageMs: 1400, timing: 'relay', softerDb: 6, x: 1 },
      delivery: { route: 'both', codec: '  Opus  ', kbps: 64, latencyMs: -3, bluetoothPercent: 140, lossPercent: 0.4, dropoutsPerMinute: 'often' },
      room: { noiseDb: 58, speakersHeard: 2.5, audio: [1, 2] },
      location: { x: 1, y: 2 },
    } } }).joined;
    assert.deepEqual(joined.details, {
      playback: { afterStageMs: 1400, timing: 'relay', softerDb: 6 },
      delivery: { route: 'both', codec: 'Opus', kbps: 64, latencyMs: null, bluetoothPercent: null, lossPercent: 0.4, dropoutsPerMinute: null },
      room: { noiseDb: 58, speakersHeard: null },
    });
    const partial = normalizeSnapshot({ location: 'ready', sets: [], joined: { ...near, sync: 'in_sync', details: { playback: 'soon', delivery: { route: 'carrier pigeon', codec: 'x'.repeat(40) } } } }).joined.details;
    assert.equal(partial.playback, null);
    assert.equal(partial.room, null);
    assert.equal(partial.delivery.route, null);
    assert.equal(partial.delivery.codec.length, 16);
    assert.equal('details' in normalizeSnapshot({ location: 'ready', sets: [], joined: { ...near } }).joined, false);
    // bandLimited is kept only when true (PROTOCOL §10.7).
    const limited = (bandLimited) => normalizeSnapshot({ location: 'ready', sets: [], joined: { ...near, sync: 'in_sync', details: { playback: { afterStageMs: 40, timing: 'stage', softerDb: 0, bandLimited } } } }).joined.details.playback;
    assert.deepEqual(limited(true), { afterStageMs: 40, timing: 'stage', softerDb: 0, bandLimited: true });
    assert.deepEqual(limited('yes'), { afterStageMs: 40, timing: 'stage', softerDb: 0 });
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

  test('keeps the normalized last snapshot in launch memory, including in browser previews', async () => {
    for (const platform of ['ios', 'android', 'browser']) {
      const raw = { location: 'ready', sets: [near], joined: { ...near, sync: 'in_sync',
        peerMap: { nearby: [{ peerId: 'friend', name: 'Alex', sync: 'in_sync', x: 123 }], fartherCount: 9 } } };
      const source = createPartySource({ platform, call: async () => raw }, { preview: () => ({ nearby: async () => raw }) });
      assert.equal(source.snapshot, null);
      const result = await source.nearby();
      assert.deepEqual(source.snapshot, result);
      assert.ok(!JSON.stringify(source.snapshot).includes('123'));
      assert.equal(createPartySource({ platform }).snapshot, null);
    }
  });

  test('an older poll cannot overwrite the latest snapshot', async () => {
    const replies = [];
    const source = createPartySource({ platform: 'ios', call: () => new Promise((resolve) => replies.push(resolve)) });
    const old = source.nearby();
    const current = source.nearby();
    replies[1]({ location: 'ready', sets: [second] });
    await current;
    replies[0]({ location: 'ready', sets: [near] });
    await old;
    assert.equal(source.snapshot.sets[0].sessionCode, second.sessionCode);
  });

  test('leave clears cached peer identities and ignores polls across the operation', async () => {
    const joined = { location: 'ready', sets: [near], joined: { ...near, sync: 'in_sync',
      peerMap: { nearby: [{ peerId: 'friend', name: 'Alex', sync: 'in_sync' }] } } };
    const replies = [];
    let delayed = false;
    let finishLeave;
    const source = createPartySource({ platform: 'android', call: (method) => {
      if (method === 'party.leave') return new Promise((resolve) => { finishLeave = resolve; });
      return delayed ? new Promise((resolve) => replies.push(resolve)) : Promise.resolve(joined);
    } });
    await source.nearby();
    delayed = true;
    const old = source.nearby();
    const leaving = source.leave();
    const during = source.nearby();
    finishLeave({});
    await leaving;
    assert.equal(source.snapshot.joined, null);
    for (const resolve of replies) resolve(joined);
    await Promise.all([old, during]);
    assert.equal(source.snapshot.joined, null);
    assert.ok(!JSON.stringify(source.snapshot).includes('friend'));
  });

  test('successful joins replace previous identities; failed operations retain known state', async () => {
    let fail = false;
    const source = createPartySource({ platform: 'ios', call: async (method) => {
      if (method === 'party.nearby') return { location: 'ready', sets: [near, second], joined: { ...near, sync: 'in_sync' } };
      if (fail) throw new Error('offline');
      return {};
    } });
    await source.nearby();
    fail = true;
    await assert.rejects(source.leave(), /offline/);
    await assert.rejects(source.join(second.sessionCode), /offline/);
    assert.equal(source.snapshot.joined.sessionCode, near.sessionCode);
    fail = false;
    await source.join(second.sessionCode);
    assert.deepEqual(source.snapshot.joined, { ...second, sync: 'joining' });
    await source.join('UNKNOWN');
    assert.equal(source.snapshot.joined, null);
  });

  test('temporary discovery errors retain the last state; unavailable discovery clears it', async () => {
    let code = null;
    const source = createPartySource({ platform: 'ios', call: async () => {
      if (code) throw Object.assign(new Error('Unavailable'), { code });
      return { location: 'ready', sets: [near], joined: { ...near, sync: 'in_sync' } };
    } });
    await source.nearby();
    assert.equal(source.stale, false);
    code = 'offline';
    await assert.rejects(source.nearby());
    assert.equal(source.stale, true);
    assert.equal(source.snapshot.joined.sync, 'in_sync');
    code = null;
    await source.nearby();
    assert.equal(source.stale, false);
    code = 'unknown_method';
    await assert.rejects(source.nearby());
    assert.equal(source.snapshot, null);
  });

  test('venue audio uses the native debug bridge', async () => {
    const calls = [];
    const source = createPartySource({ platform: 'ios', call: async (method) => { calls.push(method); } });
    await source.listen();
    await source.stopListening();
    assert.deepEqual(calls, ['simulator.listen', 'simulator.stopListening']);
    assert.equal(normalizeSnapshot({ joined: { ...near, details: { simulatorAudio: true } } }).joined.details.simulatorAudio, true);
    assert.equal(normalizeSnapshot({ joined: { ...near, details: { simulatorAudio: 'yes' } } }).joined.details.simulatorAudio, undefined);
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
    const playing = await preview.nearby();
    assert.equal(playing.joined.sync, 'in_sync');
    assert.ok(normalizeSnapshot(playing).joined.details.delivery.route);
    await preview.leave();
    assert.equal((await preview.nearby()).joined, null);
    await assert.rejects(preview.join('ZZZZZZ'), (error) => error.code === 'session_not_found');
  });
});

test('normalizePartyCode accepts typed and pasted codes and rejects the wrong length', () => {
  assert.equal(normalizePartyCode('k7m2qx'), 'K7M2QX');
  assert.equal(normalizePartyCode(' K7M-2QX '), 'K7M2QX');
  assert.equal(normalizePartyCode('k7m 2qx'), 'K7M2QX');
  assert.equal(normalizePartyCode('K7M2Q'), null);
  assert.equal(normalizePartyCode('K7M2QXA'), null);
  assert.equal(normalizePartyCode(''), null);
  assert.equal(normalizePartyCode(undefined), null);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nearbySets } from '../src/party/reach.ts';

test('reach grows with every joined speaker (docs/PROTOCOL.md §8)', () => {
  const phone = { id: 'me', x: 250, y: 0 };
  const party = { sessionCode: 'AAAAAA', name: 'Hill', speakerCount: 0, members: [{ id: 'dj', x: 0, y: 0 }] };
  assert.equal(nearbySets(phone, [party], 100)[0]!.reachable, false);
  const grown = { ...party, speakerCount: 2, members: [...party.members, { id: 'a', x: 90, y: 0 }, { id: 'b', x: 170, y: 0 }] };
  const [set] = nearbySets(phone, [grown], 100);
  assert.equal(set!.reachable, true);
  assert.equal(set!.distanceMeters, 80);
});

test('sets are ordered nearest first, and a joined phone does not count itself', () => {
  const phone = { id: 'me', x: 0, y: 0 };
  const sets = nearbySets(phone, [
    { sessionCode: 'FARFAR', name: 'Far', speakerCount: 0, members: [{ id: 'dj1', x: 300, y: 0 }] },
    { sessionCode: 'NEARBY', name: 'Near', speakerCount: 1, members: [{ id: 'dj2', x: 60, y: 0 }, { id: 'me', x: 0, y: 0 }] },
  ], 100);
  assert.deepEqual(sets.map((set) => [set.sessionCode, set.distanceMeters, set.reachable]), [['NEARBY', 60, true], ['FARFAR', 300, false]]);
});

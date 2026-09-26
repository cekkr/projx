import assert from 'node:assert/strict';
import { test } from 'node:test';
import { privatePeerMap } from '../src/party/peer-map.ts';

const viewer = { x: 100, y: 200 };
const near = { peerId: 'near-session-id', name: 'Nearby', sync: 'in_sync' as const, x: 125, y: 200 };
const far = { peerId: 'private-far-id', name: 'Private far name', sync: 'calibrating' as const, x: 125.01, y: 200 };

test('native-side projection removes far identities and all coordinates before bridging', () => {
  const result = privatePeerMap(viewer, [near, far], 3);
  assert.deepEqual(result, { nearby: [{ peerId: near.peerId, name: near.name, sync: 'in_sync' }], fartherCount: 1, unlocatedCount: 1 });
  const wire = JSON.stringify(result);
  for (const secret of [far.peerId, far.name, '125.01', '"x"', '"y"']) assert.ok(!wire.includes(secret));
});

test('turning location off or losing proximity removes even previously nearby identities', () => {
  assert.deepEqual(privatePeerMap({ ...viewer, locationOff: true }, [near, far], 3), { nearby: [], fartherCount: 0, unlocatedCount: 3 });
  assert.deepEqual(privatePeerMap(viewer, [{ ...near, x: NaN }], 1), { nearby: [], fartherCount: 0, unlocatedCount: 1 });
});

test('moving a peer farther changes only the aggregate, not a trackable point', () => {
  const result = privatePeerMap(viewer, [{ ...near, x: 400 }], 1);
  assert.deepEqual(result, { nearby: [], fartherCount: 1, unlocatedCount: 0 });
  assert.deepEqual(privatePeerMap(viewer, [{ ...near, x: 800 }], 1), result);
});

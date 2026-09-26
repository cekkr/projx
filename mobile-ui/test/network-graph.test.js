import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layoutNetwork } from '../www/js/network-graph.js';
import { mobileNetwork, selectedParty } from '../www/js/party-map.js';

const near = { sessionCode: 'NEAR22', name: 'Nearby', speakerCount: 4, reachable: true };
const far = { sessionCode: 'FAR222', name: 'Far', speakerCount: 20, reachable: false };

test('discovery displays only reported parties, with reach distinct from connections', () => {
  const model = mobileNetwork({ sets: [near, far] });
  assert.equal(model.nodes.length, 3);
  assert.deepEqual(model.links, [{ source: 'you', target: 'party:NEAR22', kind: 'reachable' }]);
  assert.equal(model.nodes[2].tone, 'muted');
  assert.equal(selectedParty({ sets: [far, near] }, null), near);
  assert.equal(selectedParty({ sets: [far, near] }, far.sessionCode), far);
  assert.equal(selectedParty({ sets: [] }, near.sessionCode), null);
});

test('joined view includes this phone and its party, without fabricating member locations', () => {
  const model = mobileNetwork({ sets: [near, far], joined: { ...near, sync: 'in_sync' } });
  assert.deepEqual(model.nodes.map((node) => node.id), ['you', 'party:NEAR22']);
  assert.equal(model.nodes[1].tone, 'live');
  assert.equal(model.nodes[1].selectable, false);
  assert.equal(model.links[0].kind, 'connected');
  assert.equal(mobileNetwork({ joined: { ...near, sync: 'calibrating' } }).nodes[1].tone, 'busy');
});

test('empty, denied and unsupported data never become a simulated network', () => {
  for (const snapshot of [null, { location: 'denied', sets: [] }, { sets: [] }]) {
    assert.deepEqual(mobileNetwork(snapshot).nodes.map((node) => node.id), ['you']);
    assert.deepEqual(mobileNetwork(snapshot).links, []);
  }
});

test('graph-js deduplicates nodes and adjacency; missing endpoints and self-links are ignored', () => {
  const result = layoutNetwork([{ id: 'you', label: 'You' }, { id: 'a', label: 'A' }, { id: 'a', label: 'A' }], [
    { source: 'you', target: 'a' }, { source: 'a', target: 'you' },
    { source: 'you', target: 'missing' }, { source: 'a', target: 'a' },
  ], 'you');
  assert.equal(result.nodes.length, 2);
  assert.equal(result.links.length, 1);
  assert.equal(result.nodes[0].connections, 1);
  assert.deepEqual([result.nodes[0].x, result.nodes[0].y], [180, 180]);
  assert.ok(result.nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y)));
});

test('discovery graph stays bounded and coordinates are stable when reports reorder', () => {
  const sets = Array.from({ length: 100 }, (_, i) => ({ ...near, sessionCode: `code${i}` }));
  assert.equal(mobileNetwork({ sets }).nodes.length, 9);
  assert.ok(mobileNetwork({ sets }, 'code99').nodes.some((node) => node.id === 'party:code99'));
  const model = mobileNetwork({ sets: [near, far] });
  const a = layoutNetwork(model.nodes, model.links, model.centerId);
  const b = layoutNetwork([...model.nodes].reverse(), model.links, model.centerId);
  for (const node of a.nodes) {
    const other = b.nodes.find((entry) => entry.id === node.id);
    assert.equal(node.x, other.x);
    assert.equal(node.y, other.y);
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layoutNetwork } from '../www/js/network-graph.js';
import { mobileNetwork, selectedParty } from '../www/js/party-map.js';
import { normalizeSnapshot } from '../www/js/party.js';

const near = { sessionCode: 'NEAR22', name: 'Nearby', speakerCount: 4, reachable: true };
const far = { sessionCode: 'FAR222', name: 'Far', speakerCount: 20, reachable: false };

test('discovery displays only reported parties, with reach distinct from connections', () => {
  const model = mobileNetwork({ sets: [near, far] });
  assert.equal(model.nodes.length, 6);
  assert.deepEqual(model.links.filter((link) => link.source === 'you'), [{ source: 'you', target: 'party:NEAR22', kind: 'reachable' }]);
  assert.equal(model.nodes[2].tone, 'muted');
  assert.equal(selectedParty({ sets: [far, near] }, null), near);
  assert.equal(selectedParty({ sets: [far, near] }, far.sessionCode), far);
  assert.equal(selectedParty({ sets: [] }, near.sessionCode), null);
});

test('joined view includes this phone and its party, without fabricating member locations', () => {
  const model = mobileNetwork({ sets: [near, far], joined: { ...near, sync: 'in_sync' } });
  assert.deepEqual(model.nodes.map((node) => node.id), ['you', 'party:NEAR22', 'other-speakers']);
  assert.equal(model.nodes[1].tone, 'live');
  assert.equal(model.nodes[1].selectable, false);
  assert.equal(model.links[0].kind, 'connected');
  assert.equal(mobileNetwork({ joined: { ...near, sync: 'calibrating' } }).nodes[1].tone, 'busy');
  // Covered by the PA (docs/PROTOCOL.md §10.2): silent on purpose, so neither live nor busy.
  assert.equal(mobileNetwork({ joined: { ...near, sync: 'covered' } }).nodes[1].tone, 'neutral');
});

test('the covered sync state survives normalization; unknown states read as joining', () => {
  assert.equal(normalizeSnapshot({ location: 'ready', joined: { ...near, sync: 'covered' } }).joined.sync, 'covered');
  assert.equal(normalizeSnapshot({ location: 'ready', joined: { ...near, sync: 'late' } }).joined.sync, 'joining');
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
  assert.equal(mobileNetwork({ sets }).nodes.length, 8);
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

test('before joining even supplied peer identities and geometry cannot enter the graph', () => {
  const snapshot = normalizeSnapshot({ location: 'ready', sets: [{ ...near, peerMap: {
    nearby: [{ peerId: 'secret', name: 'Private name', x: 123.456, y: 876.543 }], fartherCount: 2,
  } }] });
  const model = mobileNetwork(snapshot);
  const json = JSON.stringify(model);
  for (const forbidden of ['secret', 'Private name', '123.456', '876.543']) assert.ok(!json.includes(forbidden));
  assert.equal(model.nodes.filter((node) => node.id.startsWith('preview:')).length, 3);
});

test('joined graphs retain nearby sync detail but never far identities or geometry', () => {
  const snapshot = normalizeSnapshot({ location: 'ready', joined: { ...near, sync: 'in_sync', peerMap: {
    nearby: [
      { peerId: 'near1', name: 'Alex', sync: 'in_sync', x: 123.456, bearing: 23.6 },
      { peerId: 'far-secret', name: 'Private far name', proximity: 'farther', sync: 'in_sync', x: 789 },
    ], fartherCount: 20, unlocatedCount: 1, farPeers: [{ name: 'Secret list' }],
  } } });
  assert.deepEqual(snapshot.joined.peerMap, {
    nearby: [{ peerId: 'near1', name: 'Alex', sync: 'in_sync' }], fartherCount: 20, unlocatedCount: 2,
  });
  const model = mobileNetwork(snapshot);
  assert.equal(model.nodes.find((node) => node.id === 'nearby:near1').tone, 'live');
  assert.equal(model.nodes.find((node) => node.id === 'farther').label, '20 farther');
  const json = JSON.stringify(model);
  for (const secret of ['123.456', '23.6', 'far-secret', 'Private far name', 'Secret list']) assert.ok(!json.includes(secret));
  snapshot.location = 'denied';
  assert.ok(!JSON.stringify(mobileNetwork(snapshot)).includes('Alex'));
  assert.ok(!JSON.stringify(mobileNetwork({ location: 'ready', sets: [near], joined: null })).includes('near1'));
});

test('large complete graphs expand the canvas and keep every node and edge in bounds', () => {
  const nodes = [{ id: 'host', label: 'Host' }, ...Array.from({ length: 200 }, (_, i) => ({ id: `p${i}`, label: `Peer ${i}` }))];
  const layout = layoutNetwork(nodes, nodes.slice(1).map((node) => ({ source: 'host', target: node.id })), 'host');
  assert.equal(layout.nodes.length, 201);
  assert.equal(layout.links.length, 200);
  assert.ok(layout.size > 360);
  assert.ok(layout.nodes.every((node) => node.x >= 40 && node.y >= 40 && node.x <= layout.size - 40 && node.y <= layout.size - 40));
  assert.equal(new Set(layout.nodes.map((node) => `${node.x},${node.y}`)).size, 201);
});

test('joined mobile labels wrap the booth name and avoid each other, nodes and canvas edges', () => {
  const model = mobileNetwork({ location: 'ready', joined: { ...near, name: 'Hill booth (simulated)', sync: 'in_sync', peerMap: {
    nearby: Array.from({ length: 6 }, (_, i) => ({ peerId: `p${i}`, name: `Friend ${i}`, sync: 'in_sync' })),
    fartherCount: 9, unlocatedCount: 2,
  } } });
  const layout = layoutNetwork(model.nodes, model.links, model.centerId);
  assert.deepEqual(layout.nodes.find((node) => node.id.startsWith('party:')).labelLines, ['Hill booth', '(simulated)']);
  const overlap = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
  for (const node of layout.nodes) {
    const box = node.labelBox;
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= layout.size && box.y + box.height <= layout.size);
    for (const other of layout.nodes) {
      if (other !== node) assert.ok(!overlap(box, other.labelBox), `${node.id} overlaps ${other.id}`);
      assert.ok(!overlap(box, { x: other.x - 14, y: other.y - 14, width: 28, height: 28 }), `${node.id} covers ${other.id}`);
    }
  }
  const reordered = layoutNetwork([...model.nodes].reverse(), model.links, model.centerId);
  for (const node of layout.nodes) assert.deepEqual(node.labelBox, reordered.nodes.find((other) => other.id === node.id).labelBox);
  // This count used to sit directly on the vertical edge below its node.
  const farther = layout.nodes.find((node) => node.id === 'farther');
  assert.ok(farther.labelBox.y + farther.labelBox.height < farther.y);
});

test('long labels stay bounded without cutting a Unicode character in half', () => {
  const layout = layoutNetwork([{ id: 'you', label: '🎶'.repeat(40) }], [], 'you');
  const lines = layout.nodes[0].labelLines;
  assert.equal(lines.length, 2);
  assert.deepEqual([...lines[1]], [...'🎶'.repeat(16), '…']);
});

test('a crowded dance floor widens the inner ring until every label fits (seen on Android, 2026-10-03)', () => {
  const names = [2, 10, 11, 15, 17, 18, 22, 23, 27, 28];
  const model = mobileNetwork({ location: 'ready', joined: { ...near, name: 'Main stage PA (simulated DJ)', speakerCount: 131, sync: 'covered', peerMap: {
    nearby: names.map((n, i) => ({ peerId: `p${i}`, name: `Dance floor ${n}`, sync: 'covered' })), fartherCount: 119, unlocatedCount: 1,
  } } });
  const layout = layoutNetwork(model.nodes, model.links, model.centerId);
  const overlap = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
  for (const node of layout.nodes) {
    for (const other of layout.nodes) {
      if (other === node) continue;
      assert.ok(!overlap(node.labelBox, other.labelBox), `${node.label} overlaps ${other.label}`);
      assert.ok(!overlap(node.labelBox, { x: other.x - 14, y: other.y - 14, width: 28, height: 28 }), `${node.label} covers ${other.label}`);
    }
  }
  assert.ok(layout.rings.inner > 64 && layout.rings.outer >= layout.rings.inner + 60);
  // A sparse map keeps the usual rings and canvas.
  const sparse = layoutNetwork(...(({ nodes, links, centerId }) => [nodes, links, centerId])(mobileNetwork({ location: 'ready', joined: { ...near, sync: 'in_sync',
    peerMap: { nearby: [{ peerId: 'a', name: 'Alex', sync: 'in_sync' }], fartherCount: 3, unlocatedCount: 0 } } })));
  assert.deepEqual(sparse.rings, { inner: 64, outer: 116 });
  assert.equal(sparse.size, 360);
});

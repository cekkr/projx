import assert from 'node:assert/strict';
import { test } from 'node:test';
import { partyNetwork } from '../src/renderer/ui/network-model.ts';
import { idleStatus, type PartyStatus } from '../src/shared/ipc.ts';

function live(): PartyStatus {
  return { ...idleStatus(), state: 'live', mode: { kind: 'lan', port: 8787 }, peers: [
    { peerId: 'dj', role: 'host', name: 'DJ' }, { peerId: 'phone', role: 'speaker', name: '<script>unsafe</script>' },
  ], alignment: { planner: 'helper', planVersion: 2, coherent: true, maxArrivalSpreadNanos: null,
    speakers: [{ peerId: 'phone', state: 'aligned', delayNanos: 0, planVersion: 2, ackedVersion: 1, reason: null }] } };
}

test('live topology connects real peers through the helper without inferred P2P edges', () => {
  const status = live();
  const model = partyNetwork(status);
  assert.equal(model.nodes.length, 3);
  assert.deepEqual(model.links, [
    { source: 'helper', target: 'peer:dj', kind: 'connected' },
    { source: 'helper', target: 'peer:phone', kind: 'connected' },
  ]);
  assert.equal(model.nodes[2]?.label, '<script>unsafe</script>');
  assert.equal(model.nodes[2]?.tone, 'busy');
  status.alignment!.speakers[0]!.ackedVersion = 2;
  assert.equal(partyNetwork(status).nodes[2]?.tone, 'live');
  status.alignment!.speakers[0]!.state = 'rejected';
  assert.equal(partyNetwork(status).nodes[2]?.tone, 'danger');
});

test('leaves, helper loss and stop remove stale peers and links', () => {
  const status = live();
  status.peers.pop();
  assert.equal(partyNetwork(status).links.length, 1);
  status.state = 'error';
  assert.deepEqual(partyNetwork(status).nodes, []);
  assert.deepEqual(partyNetwork(idleStatus()).links, []);
});

test('large sessions keep the selected member visible with a bounded diagram', () => {
  const status = live();
  status.peers = Array.from({ length: 200 }, (_, i) => ({ peerId: String(i), role: 'speaker', name: `Phone ${i}` }));
  const model = partyNetwork(status, 'peer:199');
  assert.equal(model.nodes.length, 13);
  assert.equal(model.links.length, 12);
  assert.ok(model.nodes.some((node) => node.id === 'peer:199'));
});

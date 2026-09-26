import { createNetworkGraph } from 'appx-mobile-ui/network-graph';
import type { PartyStatus } from '../../shared/ipc.ts';
import { h } from './dom.ts';
import { partyNetwork } from './network-model.ts';

export function renderNetwork() {
  let current: PartyStatus | undefined;
  let selected = 'helper';
  let rosterKey = '';
  const graph = createNetworkGraph((id) => { selected = id; if (current) update(current); });
  const caption = h('p', { class: 'muted' });
  const picker = h('select', { 'aria-label': 'Inspect network member' });
  const details = h('p', { class: 'network-detail', role: 'status' });
  const element = h('section', { class: 'party-network', 'aria-label': 'Current network' },
    h('div', {}, h('h3', {}, 'Current network'), caption, graph.element),
    h('div', { class: 'network-inspector' }, h('label', {}, 'Inspect connection', picker), details,
      h('p', { class: 'muted' }, 'Lines show helper connections. Positions are schematic.'),
      h('p', { class: 'muted' }, 'Speakers: green = plan accepted · Amber: waiting or out of sync · Red: plan refused')));
  picker.addEventListener('change', () => { selected = picker.value; if (current) update(current); });

  function update(status: PartyStatus) {
    current = status;
    element.hidden = status.state !== 'live';
    if (!status.peers.some((peer) => `peer:${peer.peerId}` === selected)) selected = 'helper';
    const model = partyNetwork(status, selected);
    graph.update(model, selected);
    const key = JSON.stringify(status.peers);
    if (key !== rosterKey) {
      rosterKey = key;
      picker.replaceChildren(h('option', { value: 'helper' }, 'Helper'), ...status.peers.map((peer) =>
        h('option', { value: `peer:${peer.peerId}` }, `${peer.name || peer.role} · ${peer.peerId.slice(0, 6)}`)));
    }
    picker.value = selected;
    const count = status.peers.filter((peer) => peer.role === 'speaker').length;
    caption.textContent = count > 12 ? `12 of ${count} speakers shown · select any member to inspect it` : `${count} ${count === 1 ? 'speaker' : 'speakers'} connected`;
    const peer = status.peers.find((entry) => `peer:${entry.peerId}` === selected);
    const alignment = status.alignment?.speakers.find((entry) => entry.peerId === peer?.peerId);
    details.textContent = peer
      ? `${peer.name || peer.role}\n${peer.peerId}\nConnected through the helper\nAlignment: ${alignment?.state === 'aligned' && alignment.ackedVersion < alignment.planVersion ? 'plan awaiting acknowledgement' : alignment?.state ?? 'waiting for measurement'}${alignment?.reason ? ` (${alignment.reason.replaceAll('_', ' ')})` : ''}`
      : `${status.mode?.kind === 'remote' ? 'Remote helper' : 'Embedded LAN helper'}\n${status.helperUrl ?? ''}\nPlanner: ${status.alignment?.planner === 'host' ? 'this computer' : 'helper'}`;
  }
  return { element, update };
}

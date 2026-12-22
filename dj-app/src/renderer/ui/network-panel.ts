import { createNetworkGraph } from 'projx-mobile-ui/network-graph';
import type { PartyStatus } from '../../shared/ipc.ts';
import { h } from './dom.ts';
import { partyNetwork } from './network-model.ts';

/** A speaker's share of each channel of a stereo or surround program, as planned (docs/PROTOCOL.md §11.3). */
export function describeChannels(gains: readonly number[] | undefined): string {
  if (!gains) return '';
  const labels = gains.length === 2 ? ['Left', 'Right'] : ['Left', 'Right', 'Centre', 'Bass (LFE)', 'Surround left', 'Surround right'];
  return `\nLast planned music channels:\n${gains.map((gain, channel) => `${labels[channel]}: ${Math.round(gain * 100)}%`).join('\n')}`;
}

export function renderNetwork() {
  let current: PartyStatus | undefined;
  let selected = 'helper';
  let rosterKey = '';
  const graph = createNetworkGraph(inspect);
  const viewport = h('div', { class: 'network-viewport', tabindex: 0, 'aria-label': 'Complete peer map; scroll when enlarged' }, graph.element);
  const zoom = h('button', { type: 'button', class: 'secondary', 'aria-pressed': 'false' }, 'Enlarge map');
  const caption = h('p', { class: 'muted' });
  const picker = h('select', { 'aria-label': 'Inspect network member' });
  const details = h('p', { class: 'network-detail', role: 'status' });
  const element = h('section', { class: 'party-network', 'aria-label': 'Current network' },
    h('div', { class: 'network-map-column' }, h('h3', {}, 'Current network'), caption, viewport, zoom),
    h('div', { class: 'network-inspector' }, h('label', {}, 'Inspect connection', picker), details,
      h('p', { class: 'muted' }, 'Lines show each phone\'s connection through the helper. Positions are not to scale.'),
      h('p', { class: 'muted' }, 'Green: ready to play · Amber: getting ready or out of sync · Red: refused its settings')));
  function revealSelected() {
    if (viewport.dataset.zoom === 'detail') {
      [...graph.element.querySelectorAll('[data-node-id]')].find((node) => node.getAttribute('data-node-id') === selected)
        ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }
  function inspect(id: string) {
    selected = id;
    if (current) update(current);
    revealSelected();
  }
  picker.addEventListener('change', () => inspect(picker.value));
  zoom.addEventListener('click', () => {
    const detailed = viewport.dataset.zoom !== 'detail';
    viewport.dataset.zoom = detailed ? 'detail' : 'fit';
    zoom.textContent = detailed ? 'Fit entire map' : 'Enlarge map';
    zoom.setAttribute('aria-pressed', String(detailed));
    revealSelected();
  });

  function update(status: PartyStatus) {
    current = status;
    element.hidden = status.state !== 'live';
    if (!status.peers.some((peer) => `peer:${peer.peerId}` === selected)) selected = 'helper';
    const model = partyNetwork(status);
    graph.update(model, selected);
    const key = JSON.stringify(status.peers);
    if (key !== rosterKey) {
      rosterKey = key;
      picker.replaceChildren(h('option', { value: 'helper' }, 'Helper'), ...status.peers.map((peer) =>
        h('option', { value: `peer:${peer.peerId}` }, `${peer.name || peer.role} · ${peer.peerId.slice(0, 6)}`)));
    }
    picker.value = selected;
    const count = status.peers.filter((peer) => peer.role === 'speaker').length;
    caption.textContent = `${count} ${count === 1 ? 'speaker' : 'speakers'} connected · all peers shown`;
    const peer = status.peers.find((entry) => `peer:${entry.peerId}` === selected);
    const alignment = status.alignment?.speakers.find((entry) => entry.peerId === peer?.peerId);
    const gains = alignment?.bandGainDb;
    const bandLabels = ['40–120 Hz', '120–300 Hz', '300–800 Hz', '800 Hz–2 kHz', '2–5 kHz', '5–16 kHz'];
    const equalization = gains ? `\nLast planned band gains${alignment.equalized ? ' · equalized' : ''}:\n${gains.map((gain, band) => `${bandLabels[band]}: ${gain === null ? 'muted' : `${gain.toFixed(1)} dB`}`).join('\n')}` : '';
    details.textContent = peer
      ? `${peer.name || peer.role}\n${peer.peerId}\nConnected through the helper\nAlignment: ${alignment && ['aligned', 'wavefront', 'relay'].includes(alignment.state) && alignment.ackedVersion < alignment.planVersion ? 'plan awaiting acknowledgement' : alignment?.state ?? 'waiting for measurement'}${alignment?.reason ? ` (${alignment.reason.replaceAll('_', ' ')})` : ''}${equalization}${describeChannels(alignment?.channelGain)}`
      : `${status.mode?.kind === 'remote' ? 'Remote helper' : 'Embedded LAN helper'}\n${status.helperUrl ?? ''}\nPlanner: ${status.alignment?.planner === 'host' ? 'this computer' : 'helper'}`;
  }
  return { element, update };
}

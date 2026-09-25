// Party network panel: start/stop the party (embedded LAN helper or remote helper) and show its status.

import type { DjApi, PartyMode, PartyStatus } from '../../shared/ipc.ts';
import { h } from './dom.ts';

const STATE_LABELS: Record<PartyStatus['state'], string> = {
  idle: 'Offline',
  starting: 'Starting…',
  live: 'Live',
  stopping: 'Stopping…',
  error: 'Error',
};

export function renderPartyPanel(root: HTMLElement, api: DjApi): void {
  const lanRadio = h('input', { type: 'radio', name: 'mode', value: 'lan', checked: true });
  const remoteRadio = h('input', { type: 'radio', name: 'mode', value: 'remote' });
  const portInput = h('input', { type: 'number', min: 0, max: 65535, value: 8787, 'aria-label': 'LAN port' });
  const urlInput = h('input', { type: 'url', placeholder: 'wss://helper.example/ws', 'aria-label': 'Helper URL' });
  const button = h('button', { type: 'button' }, 'Start party');
  const badge = h('span', { class: 'badge' });
  const details = h('div', { class: 'party-details' });

  let status: PartyStatus | undefined;

  function selectedMode(): PartyMode {
    return remoteRadio.checked
      ? { kind: 'remote', url: urlInput.value }
      : { kind: 'lan', port: Number(portInput.value) };
  }

  function render(next: PartyStatus): void {
    status = next;
    badge.textContent = STATE_LABELS[next.state];
    badge.dataset.state = next.state;
    const busy = next.state === 'starting' || next.state === 'stopping';
    button.disabled = busy;
    button.textContent = next.state === 'live' ? 'Stop party' : 'Start party';
    for (const input of [lanRadio, remoteRadio, portInput, urlInput]) {
      input.disabled = busy || next.state === 'live';
    }

    const speakers = next.peers.filter((peer) => peer.role === 'speaker');
    const sections: Array<HTMLElement | null> = [
      next.error ? h('p', { class: 'error' }, next.error) : null,
      next.sessionCode
        ? h('div', { class: 'session-code' }, h('span', { class: 'muted' }, 'Session code'), h('strong', {}, next.sessionCode))
        : null,
      next.joinUrls.length
        ? h('div', {}, h('div', { class: 'muted' }, 'Speakers connect to'), h('ul', { class: 'urls' }, next.joinUrls.map((url) => h('li', {}, url))))
        : null,
      next.state === 'live'
        ? h(
            'div',
            {},
            h('div', { class: 'muted' }, `Speakers (${speakers.length})`),
            speakers.length
              ? h('ul', { class: 'peers' }, speakers.map((peer) => h('li', {}, peer.name || 'Unnamed speaker', h('span', { class: 'muted' }, ` ${peer.peerId.slice(0, 8)}`))))
              : h('p', { class: 'muted' }, 'Waiting for speakers to join…'),
          )
        : null,
    ];
    details.replaceChildren(...sections.filter((section) => section !== null));
  }

  button.addEventListener('click', () => {
    void (status?.state === 'live' ? api.party.stop() : api.party.start(selectedMode())).then(render);
  });
  api.party.onStatus(render);
  void api.party.status().then(render);

  root.append(
    h('div', { class: 'panel-header' }, h('h2', {}, 'Party network'), badge),
    h(
      'div',
      { class: 'mode' },
      h('label', {}, lanRadio, ' This computer (LAN) — port ', portInput),
      h('label', {}, remoteRadio, ' Remote helper ', urlInput),
    ),
    button,
    details,
  );
}

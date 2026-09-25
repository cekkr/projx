// Party controls, split into the pieces of the one-column layout: the always-visible status bar
// (state, party code, speaker count, the one big start/stop button), the speaker list, and the
// network setup that lives in a collapsed section.

import type { DjApi, PartyMode, PartyStatus } from '../../shared/ipc.ts';
import { h } from './dom.ts';

const STATE_LABELS: Record<PartyStatus['state'], string> = {
  idle: 'Offline',
  starting: 'Starting…',
  live: 'Live',
  stopping: 'Stopping…',
  error: 'Error',
};

/** A second click within this window is needed to stop a live party (no accidental stops mid-set). */
const STOP_CONFIRM_MS = 4_000;

export interface PartyView {
  bar: HTMLElement;
  speakers: HTMLElement;
  network: HTMLElement;
  /** One-line description of the network mode, for the collapsed section's summary. */
  networkSummary: HTMLElement;
}

export function renderParty(api: DjApi): PartyView {
  const stateLabel = h('span', { class: 'state-label' });
  const code = h('strong', { class: 'stat-value code' });
  const count = h('strong', { class: 'stat-value' });
  const button = h('button', { type: 'button', class: 'main-action' });
  const alert = h('p', { class: 'bar-error', role: 'alert' });
  const bar = h('header', { class: 'status-bar' },
    h('div', { class: 'bar-row' },
      h('div', { class: 'state' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), stateLabel),
      h('div', { class: 'stat' }, h('span', { class: 'stat-label' }, 'Party code'), code),
      h('div', { class: 'stat' }, h('span', { class: 'stat-label' }, 'Speakers'), count),
      button),
    alert);

  const speakerList = h('ul', { class: 'speaker-list' });
  const speakerHint = h('p', { class: 'muted' });
  const speakers = h('div', {}, speakerHint, speakerList);

  const lanRadio = h('input', { type: 'radio', name: 'mode', value: 'lan', checked: true });
  const remoteRadio = h('input', { type: 'radio', name: 'mode', value: 'remote' });
  const portInput = h('input', { type: 'number', min: 0, max: 65535, value: 8787, 'aria-label': 'LAN port' });
  const urlInput = h('input', { type: 'url', placeholder: 'wss://helper.example/ws', 'aria-label': 'Helper URL' });
  const joinUrls = h('div');
  const networkSummary = h('span', { class: 'summary-detail' });
  const network = h('div', {},
    h('div', { class: 'mode' },
      h('label', {}, lanRadio, ' This computer, on the local network. Port ', portInput),
      h('label', {}, remoteRadio, ' Remote helper ', urlInput)),
    h('p', { class: 'muted' }, 'Change the network before starting the party.'),
    joinUrls);

  let status: PartyStatus | undefined;
  let confirmTimer: ReturnType<typeof setTimeout> | undefined;

  function selectedMode(): PartyMode {
    return remoteRadio.checked
      ? { kind: 'remote', url: urlInput.value }
      : { kind: 'lan', port: Number(portInput.value) };
  }

  function describeMode(mode: PartyMode): string {
    return mode.kind === 'lan' ? `This computer · port ${mode.port}` : `Remote · ${mode.url || 'no URL set'}`;
  }

  function resetConfirm(): void {
    clearTimeout(confirmTimer);
    confirmTimer = undefined;
    delete button.dataset.confirm;
  }

  function render(next: PartyStatus): void {
    status = next;
    const live = next.state === 'live';
    // Speaker joins push status too; they must not cancel a pending stop confirmation.
    if (!live) resetConfirm();
    bar.dataset.state = next.state;
    stateLabel.textContent = STATE_LABELS[next.state];
    const busy = next.state === 'starting' || next.state === 'stopping';
    button.disabled = busy;
    button.textContent = button.dataset.confirm ? 'Click again to stop' : live || next.state === 'stopping' ? 'Stop party' : 'Start party';
    button.dataset.kind = live ? 'stop' : 'start';
    for (const input of [lanRadio, remoteRadio, portInput, urlInput]) {
      input.disabled = busy || live;
    }
    alert.textContent = next.error ?? '';
    alert.hidden = !next.error;

    const members = next.peers.filter((peer) => peer.role === 'speaker');
    code.textContent = next.sessionCode ?? '——————';
    count.textContent = String(members.length);
    speakerHint.textContent = live
      ? members.length ? '' : 'Waiting for phones to join…'
      : 'Start the party, then phones nearby can join as speakers.';
    speakerHint.hidden = speakerHint.textContent === '';
    speakerList.replaceChildren(...members.map((peer) =>
      h('li', {}, peer.name || 'Speaker', h('span', { class: 'muted' }, ` ${peer.peerId.slice(0, 6)}`))));

    networkSummary.textContent = describeMode(next.mode ?? selectedMode());
    joinUrls.replaceChildren(...(next.joinUrls.length
      ? [h('div', { class: 'muted' }, 'Speakers connect to'), h('ul', { class: 'urls' }, next.joinUrls.map((url) => h('li', {}, url)))]
      : []));
  }

  button.addEventListener('click', () => {
    if (status?.state === 'live') {
      if (!button.dataset.confirm) {
        button.dataset.confirm = 'true';
        button.textContent = 'Click again to stop';
        confirmTimer = setTimeout(() => {
          resetConfirm();
          if (status) render(status);
        }, STOP_CONFIRM_MS);
        return;
      }
      resetConfirm();
      void api.party.stop().then(render);
    } else {
      void api.party.start(selectedMode()).then(render);
    }
  });
  for (const input of [lanRadio, remoteRadio, portInput, urlInput]) {
    input.addEventListener('input', () => {
      networkSummary.textContent = describeMode(selectedMode());
    });
  }
  api.party.onStatus(render);
  void api.party.status().then(render);

  return { bar, speakers, network, networkSummary };
}

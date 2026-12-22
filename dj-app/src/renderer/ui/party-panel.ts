// Party controls, split into the pieces of the one-column layout: the always-visible status bar
// (state, party code, speaker count, the one big start/stop button), the speaker list with each
// speaker's alignment, and the network setup that lives in a collapsed section.

import { idleStatus, type DjApi, type PartyMode, type PartyStatus, type PlannerChoice, type SpeakerAlignment } from '../../shared/ipc.ts';
import { isProgramLayout, type ProgramLayout } from '../../shared/program-layout.ts';
import type { AudioEngine } from '../audio/engine.ts';
import type { OutputClock } from '../audio/output-clock.ts';
import { h } from './dom.ts';
import { renderNetwork } from './network-panel.ts';
import { SPEAKER_GROUPS, speakerHeadline, speakerRank, summarizeSpeakers } from './speaker-overview.ts';

const STATE_LABELS: Record<PartyStatus['state'], string> = {
  idle: 'Offline',
  starting: 'Starting…',
  live: 'Live',
  stopping: 'Stopping…',
  error: 'Error',
};

/** A second click within this window is needed to stop a live party (no accidental stops mid-set). */
const STOP_CONFIRM_MS = 4_000;

const LAYOUT_LABELS: Record<ProgramLayout, string> = { mono: 'Mono', stereo: 'Stereo', surround: 'Surround 5.1' };

/** Tone of a speaker chip: colour is reserved for state (green live, amber busy, red error). */
type ChipTone = 'live' | 'busy' | 'danger' | 'quiet';

/** Short label for a speaker's alignment; formatting only, the planner computes the delay. */
function describeAlignment(alignment: SpeakerAlignment | undefined): { text: string; tone: ChipTone } {
  switch (alignment?.state) {
    case undefined:
    case 'waiting':
      return { text: 'getting ready', tone: 'quiet' };
    case 'unmeasured':
      // Hears neither the PA nor its wavefront yet, so it waits rather than play ahead of it.
      return { text: "can't hear the PA yet", tone: 'quiet' };
    case 'aligned':
    case 'wavefront':
    case 'relay': {
      // Wavefront delays run to seconds (a phone plays as the PA's sound passes it, docs/PROTOCOL.md §10);
      // far from the PA, speakers relay at the plateau (P2P §57).
      const ms = (alignment.delayNanos ?? 0) / 1e6;
      const delay = ms >= 1_000 ? `+${(ms / 1_000).toFixed(2)} s` : `+${ms.toFixed(1)} ms`;
      const timing = alignment.state === 'aligned' ? delay : `${delay} ${alignment.state}`;
      const text = `${timing}${alignment.equalized === true ? ' · equalized' : ''}`;
      return alignment.ackedVersion >= alignment.planVersion ? { text, tone: 'live' } : { text: `settling on ${text}`, tone: 'busy' };
    }
    case 'late':
      // In the live zone the PA covers it; its program cannot arrive before the PA's sound does.
      return { text: 'covered by the PA', tone: 'quiet' };
    case 'excluded':
      return { text: 'silenced to avoid echoes', tone: 'busy' };
    case 'incoherent':
      return { text: 'out of sync', tone: 'busy' };
    case 'infeasible':
      return { text: 'cannot align', tone: 'busy' };
    case 'rejected':
      return { text: `refused its settings: ${(alignment.reason ?? 'no reason').replaceAll('_', ' ')}`, tone: 'danger' };
  }
}

export interface PartyView {
  bar: HTMLElement;
  speakers: HTMLElement;
  /** The live helper topology and member inspector, for the folded Connections section. */
  connections: HTMLElement;
  network: HTMLElement;
  /** One-line description of the network mode, for the collapsed section's summary. */
  networkSummary: HTMLElement;
  refreshOutputs(): Promise<void>;
  showAudioError(message: string): void;
  showOutputClock(clock: OutputClock | null): void;
  /** How many music inputs are on, for the status bar's warning when a live party has none. */
  showMusicInputs(count: number): void;
}

export function renderParty(api: DjApi, audio: Pick<AudioEngine, 'listDjSetOutputs' | 'prepareDjSetOutput' | 'disableDjSetOutput'>): PartyView {
  const stateLabel = h('span', { class: 'state-label' });
  // The code is selectable, so Edit › Copy (or ⌘C) copies it for a guest whose location is off.
  const code = h('strong', { class: 'stat-value code', title: 'Phones nearby join by themselves. Others type this code.' });
  const count = h('strong', { class: 'stat-value' });
  const musicStat = h('strong', { class: 'stat-value music-stat' });
  const button = h('button', { type: 'button', class: 'main-action' });
  const alert = h('p', { class: 'bar-error', role: 'alert' });
  const bar = h('header', { class: 'status-bar' },
    h('div', { class: 'bar-row' },
      h('div', { class: 'state' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), stateLabel),
      h('div', { class: 'stat' }, h('span', { class: 'stat-label' }, 'Party code'), code),
      h('div', { class: 'stat' }, h('span', { class: 'stat-label' }, 'Speakers'), count),
      h('div', { class: 'stat' }, h('span', { class: 'stat-label' }, 'Music in'), musicStat),
      button),
    alert);

  const speakerList = h('ul', { class: 'speaker-list' });
  const headline = h('p', { class: 'speaker-headline' });
  const overview = h('div', { class: 'speaker-overview', 'aria-label': 'Speaker overview' });
  const delaySummary = h('p', { class: 'muted delay-summary' });
  const listSummary = h('summary');
  const speakerDetails = h('details', { class: 'speaker-details' }, listSummary, speakerList);
  const speakerHint = h('p', { class: 'muted' });
  const topology = renderNetwork();
  const speakers = h('div', {}, speakerHint, headline, overview, delaySummary, speakerDetails);

  const lanRadio = h('input', { type: 'radio', name: 'mode', value: 'lan', checked: true });
  const remoteRadio = h('input', { type: 'radio', name: 'mode', value: 'remote' });
  const portInput = h('input', { type: 'number', min: 0, max: 65535, value: 8787, 'aria-label': 'LAN port' });
  const urlInput = h('input', { type: 'url', placeholder: 'wss://helper.example/ws', 'aria-label': 'Helper URL' });
  const helperPlanRadio = h('input', { type: 'radio', name: 'planner', value: 'helper', checked: true });
  const hostPlanRadio = h('input', { type: 'radio', name: 'planner', value: 'host' });
  // The DJ set through this computer (docs/PROTOCOL.md §10.7): it may wait for its nearest speakers.
  const lookaheadSelect = h('select', { 'aria-label': 'DJ set look-ahead' },
    ...[[0, 'The mixer feeds the PA directly: it plays at once'], [100, 'Through projX, waiting up to 0.1 s'], [200, 'Through projX, waiting up to 0.2 s'],
      [300, 'Through projX, waiting up to 0.3 s'], [500, 'Through projX, waiting up to 0.5 s']]
      .map(([value, label]) => h('option', { value: String(value) }, String(label))));
  const outputSelect = h('select', { id: 'dj-set-output' }, h('option', { value: '' }, 'System default'));
  const outputRow = h('label', { hidden: true }, 'PA output ', outputSelect);
  // The party hears these channels (docs/PROTOCOL.md §11); the planner spreads them over the phones.
  const layoutSelect = h('select', { 'aria-label': 'Music channels' },
    h('option', { value: 'stereo', selected: true }, 'Stereo: left and right'),
    h('option', { value: 'surround' }, 'Surround 5.1: needs a six-channel input'),
    h('option', { value: 'mono' }, 'Mono: every phone plays the same'));
  const layoutNote = h('p', { class: 'muted', hidden: true });
  const joinUrls = h('div');
  const timing = h('p', { class: 'muted', hidden: true });
  const outputTiming = h('p', { class: 'muted', hidden: true });
  const networkSummary = h('span', { class: 'summary-detail' });
  const advanced = h('details', { class: 'advanced' }, h('summary', {}, 'Advanced'),
    h('div', { class: 'mode' },
      h('label', {}, 'Local network port ', portInput)),
    h('div', { class: 'mode mode-group' },
      h('span', { class: 'muted' }, 'Speaker timing is planned'),
      h('label', {}, helperPlanRadio, ' by the helper (recommended)'),
      h('label', {}, hostPlanRadio, ' on this computer')));
  const network = h('div', {},
    h('div', { class: 'mode' },
      h('span', { class: 'setup-label' }, 'Where the party runs'),
      h('label', {}, lanRadio, ' This computer, on the venue\'s Wi-Fi or network'),
      h('label', {}, remoteRadio, ' An online helper ', urlInput)),
    h('div', { class: 'mode mode-group' },
      h('span', { class: 'setup-label' }, 'How the PA gets the music'),
      h('label', {}, lookaheadSelect),
      outputRow,
      h('span', { class: 'muted' }, 'Through projX: connect the mixer\'s master to an input above and this computer\'s output to the PA. Your headphones and booth out stay live; the PA waits only as long as the phones around it need.')),
    h('div', { class: 'mode mode-group' },
      h('span', { class: 'setup-label' }, 'Music channels'),
      h('label', {}, layoutSelect),
      h('span', { class: 'muted' }, 'Phones share out the channels by where they stand, so guests hear left and right around the party. A phone that doesn\'t know its place plays them all.')),
    layoutNote,
    advanced,
    h('p', { class: 'muted' }, 'Setup is locked while the party is live.'),
    joinUrls, timing, outputTiming);
  const inputs = [lanRadio, remoteRadio, portInput, urlInput, helperPlanRadio, hostPlanRadio, lookaheadSelect, layoutSelect];

  let status = idleStatus();
  let starting = false;
  let audioError = '';
  let outputRefresh = 0;
  let confirmTimer: ReturnType<typeof setTimeout> | undefined;
  let musicInputs = 0;

  function showMusicInputs(active: number): void {
    musicInputs = active;
    drawMusic();
  }

  /** A live party with no music input plays silence; say so where the DJ looks. */
  function drawMusic(): void {
    musicStat.textContent = musicInputs === 0 ? 'None' : `${musicInputs} on`;
    musicStat.dataset.warn = String(musicInputs === 0 && status.state === 'live');
    musicStat.title = musicInputs === 0 ? 'Turn on an input under Music in.' : '';
  }

  function showAudioError(message: string): void {
    audioError = message;
    alert.textContent = audioError || status.error || '';
    alert.hidden = !alert.textContent;
  }

  async function refreshOutputs(): Promise<void> {
    const refresh = ++outputRefresh;
    const devices = await audio.listDjSetOutputs().catch(() => null);
    if (!devices || refresh !== outputRefresh) return;
    const selected = outputSelect.value;
    const missing = selected !== '' && !devices.some(({ deviceId }) => deviceId === selected);
    outputSelect.replaceChildren(h('option', { value: '' }, 'System default'), ...devices.map(({ deviceId, label }, index) =>
      h('option', { value: deviceId }, label || `Audio output ${index + 1}`)));
    if (missing) outputSelect.append(h('option', { value: selected, disabled: true }, 'Selected output unavailable'));
    outputSelect.value = selected;
    if (missing && (status.djSet || (starting && lookaheadSelect.value !== '0'))) {
      audio.disableDjSetOutput();
      showOutputClock(null);
      showAudioError('The DJ set output was disconnected. Choose an available output in Network before restarting the party.');
    }
  }

  function showOutputClock(clock: OutputClock | null): void {
    const latency = clock?.outputLatencyS == null ? '' : ` · Estimated output latency ${(clock.outputLatencyS * 1000).toFixed(1)} ms`;
    outputTiming.textContent = clock ? `DJ audio clock linked · IPC half-RTT ${(Number(clock.ipcUncertaintyNanos) / 1e6).toFixed(2)} ms${latency}` : '';
    outputTiming.hidden = !clock;
  }

  function drawSpeakerList(): void {
    const members = status.state === 'live' ? status.peers.filter((peer) => peer.role === 'speaker') : [];
    const byId = new Map(status.alignment?.speakers.map((speaker) => [speaker.peerId, speaker]));
    // Speakers needing attention first; the sort is stable, so join order holds within a group.
    const ranked = speakerDetails.open
      ? members.map((peer) => ({ peer, alignment: byId.get(peer.peerId) }))
        .sort((a, b) => speakerRank(a.alignment) - speakerRank(b.alignment))
      : [];
    speakerList.replaceChildren(...ranked.map(({ peer, alignment: entry }) => {
      const alignment = describeAlignment(entry);
      return h('li', { title: `Peer ${peer.peerId}` },
        peer.name || 'Speaker',
        h('span', { class: 'alignment', 'data-tone': alignment.tone }, alignment.text));
    }));
  }
  speakerDetails.addEventListener('toggle', drawSpeakerList);

  function selectedMode(): PartyMode {
    const planner: PlannerChoice = hostPlanRadio.checked ? 'host' : 'helper';
    const djSetLookaheadMs = Number(lookaheadSelect.value);
    const programLayout = isProgramLayout(layoutSelect.value) ? layoutSelect.value : 'stereo';
    return remoteRadio.checked
      ? { kind: 'remote', url: urlInput.value, planner, djSetLookaheadMs, programLayout }
      : { kind: 'lan', port: Number(portInput.value), planner, djSetLookaheadMs, programLayout };
  }

  /** `planner` is the effective one once live: an older helper leaves the planning to this computer. */
  function describeMode(mode: PartyMode, planner: PlannerChoice = mode.planner ?? 'helper'): string {
    const where = mode.kind === 'lan' ? 'This computer' : `Online helper · ${mode.url || 'no address yet'}`;
    const djSet = mode.djSetLookaheadMs ? ` · PA through projX, up to ${(mode.djSetLookaheadMs / 1000).toFixed(1)} s` : ' · PA from the mixer';
    const channels = LAYOUT_LABELS[mode.programLayout ?? 'stereo'];
    return `${where} · ${channels}${planner === 'host' ? ' · aligned here' : ''}${djSet}`;
  }

  function resetConfirm(): void {
    clearTimeout(confirmTimer);
    confirmTimer = undefined;
    delete button.dataset.confirm;
  }

  function drawControls(): void {
    const live = status.state === 'live';
    // Speaker joins push status too; they must not cancel a pending stop confirmation.
    if (!live) resetConfirm();
    bar.dataset.state = status.state;
    stateLabel.textContent = STATE_LABELS[status.state];
    const busy = starting || status.state === 'starting' || status.state === 'stopping';
    button.disabled = busy;
    button.textContent = button.dataset.confirm ? 'Click again to stop' : live || status.state === 'stopping' ? 'Stop party'
      : starting || status.state === 'starting' ? 'Starting…' : 'Start party';
    button.dataset.kind = live ? 'stop' : 'start';
    for (const input of inputs) {
      input.disabled = busy || live;
    }
    outputSelect.disabled = busy || live;
    showAudioError(audioError);
    drawMusic();
  }

  function render(next: PartyStatus): void {
    status = next;
    topology.update(next);
    drawControls();
    const live = next.state === 'live';
    const members = next.peers.filter((peer) => peer.role === 'speaker');
    code.textContent = next.sessionCode ?? '——————';
    count.textContent = String(members.length);
    speakerHint.textContent = live
      ? members.length ? '' : 'Waiting for phones to join. Phones nearby with projX open join by themselves; others can type the party code.'
      : 'Start the party, then phones nearby join as speakers.';
    speakerHint.hidden = speakerHint.textContent === '';
    const summary = summarizeSpeakers(next);
    const lines = speakerHeadline(summary.counts);
    headline.replaceChildren(...(lines ? [h('strong', {}, lines.ready),
      ...(lines.attention ? [h('span', { class: 'attention' }, ` · ${lines.attention}`)] : [])] : []));
    overview.hidden = headline.hidden = delaySummary.hidden = speakerDetails.hidden = !live || members.length === 0;
    overview.replaceChildren(...SPEAKER_GROUPS.filter((group) => summary.counts[group.key] > 0).map((group) =>
      h('div', { class: 'speaker-total', 'data-tone': group.tone },
        h('strong', {}, summary.counts[group.key]), h('span', {}, group.label))));
    const djSet = next.djSet?.delayMs != null ? ` · the PA waits ${(next.djSet.delayMs / 1000).toFixed(2)} s for the phones around it` : '';
    delaySummary.textContent = summary.longestDelayNanos === null ? 'Speakers are measuring the room.'
      : `The farthest speakers play ${(summary.longestDelayNanos / 1e9).toFixed(2)} s after the PA (at most 3 s)${djSet}`;
    listSummary.textContent = `Show all ${members.length} ${members.length === 1 ? 'speaker' : 'speakers'}`;
    if (!live) speakerDetails.open = false;
    drawSpeakerList();

    networkSummary.textContent = next.mode ? describeMode(next.mode, next.alignment?.planner) : describeMode(selectedMode());
    joinUrls.replaceChildren(...(next.joinUrls.length
      ? [h('div', { class: 'muted' }, 'Phones on this network reach the party at'), h('ul', { class: 'urls' }, next.joinUrls.map((url) => h('li', {}, url)))]
      : []));
    const fallback = live && next.programLayout === 'mono' && (next.mode?.programLayout ?? 'stereo') !== 'mono';
    layoutNote.textContent = fallback ? 'This helper is too old to share out channels, so every phone plays the same mono music.' : '';
    layoutNote.hidden = !fallback;
    timing.textContent = live && next.mode?.kind === 'lan' ? 'This computer provides the party clock'
      : live && next.helperRoundTripNanos !== null ? `Helper round trip ${(next.helperRoundTripNanos / 1e6).toFixed(1)} ms` : '';
    timing.hidden = !timing.textContent;
  }

  /** Setup a DJ can fix before the party starts, in words; main validates everything again. */
  function setupProblem(mode: PartyMode): string | null {
    if (mode.kind === 'remote' && !/^wss?:\/\/[^\s/]+/.test(mode.url.trim())) {
      return 'Enter the online helper\'s address in Setup. It starts with wss://.';
    }
    if (mode.kind === 'lan' && (!Number.isInteger(mode.port) || mode.port < 0 || mode.port > 65535)) {
      return 'The local network port in Setup › Advanced must be a whole number from 0 to 65535.';
    }
    return null;
  }

  async function start(): Promise<void> {
    const mode = selectedMode();
    if (mode.kind === 'remote') mode.url = mode.url.trim();
    const problem = setupProblem(mode);
    if (problem) {
      showAudioError(problem);
      return;
    }
    starting = true;
    showAudioError('');
    drawControls();
    try {
      if (mode.djSetLookaheadMs) await audio.prepareDjSetOutput(outputSelect.value);
      if (!audioError) render(await api.party.start(mode));
    } catch (error) {
      showAudioError(error instanceof Error ? error.message : String(error));
    } finally {
      starting = false;
      drawControls();
    }
  }

  button.addEventListener('click', () => {
    if (status.state === 'live') {
      if (!button.dataset.confirm) {
        button.dataset.confirm = 'true';
        button.textContent = 'Click again to stop';
        confirmTimer = setTimeout(() => {
          resetConfirm();
          drawControls();
        }, STOP_CONFIRM_MS);
        return;
      }
      resetConfirm();
      void api.party.stop().then(render);
    } else if (!starting) {
      void start();
    }
  });
  for (const input of inputs) {
    input.addEventListener('input', () => {
      networkSummary.textContent = describeMode(selectedMode());
    });
  }
  lookaheadSelect.addEventListener('input', () => {
    outputRow.hidden = lookaheadSelect.value === '0';
    if (!outputRow.hidden) void refreshOutputs();
  });
  api.party.onStatus(render);
  render(status);
  void api.party.status().then(render);

  return { bar, speakers, connections: topology.element, network, networkSummary, refreshOutputs, showAudioError, showOutputClock, showMusicInputs };
}

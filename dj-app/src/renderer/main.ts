import type { DjApi } from '../shared/ipc.ts';
import { AudioEngine } from './audio/engine.ts';
import { runSmokeTest } from './smoke.ts';
import { h } from './ui/dom.ts';
import { renderMusic } from './ui/inputs-panel.ts';
import { renderParty } from './ui/party-panel.ts';

declare global {
  interface Window {
    projxDj: DjApi;
  }
}

const api = window.projxDj;
const info = await api.app.info();
const engine = new AudioEngine();

// One column, top to bottom: status bar, music in, speakers; setup and analysis stay folded away
// so a busy DJ in a dark booth sees only what matters mid-set.
const party = renderParty(api, engine);
const music = renderMusic(engine);
const network = h('details', { class: 'step folded' },
  h('summary', {}, h('span', {}, 'Network'), party.networkSummary), party.network);
network.addEventListener('toggle', () => { if (network.open) void party.refreshOutputs(); });
navigator.mediaDevices.addEventListener('devicechange', () => void party.refreshOutputs());
document.getElementById('app')!.append(
  party.bar,
  h('div', { class: 'flow' },
    h('section', { class: 'step' }, h('h2', {}, 'Music in'), music.music),
    h('section', { class: 'step' }, h('h2', {}, 'Speakers'), party.speakers),
    network,
    h('details', { class: 'step folded' }, h('summary', {}, h('span', {}, 'Spectrum')), music.spectrum),
    h('footer', { class: 'muted' }, `projX DJ Set ${info.version} · Electron ${info.electron} · ${info.platform}`)),
);

// The DJ set through this computer (docs/PROTOCOL.md §10.7): it plays while the party is live and moves
// to each delay its plans accept, along the §9.6 ramp.
let djSetUpdate = 0;
let clockSession: string | null = null;
let clockPending = false;

async function measureOutputClock(): Promise<void> {
  const session = clockSession;
  if (!session || clockPending) return;
  clockPending = true;
  try {
    const clock = await engine.measureDjSetClock(api.clock.probe).catch(() => null);
    if (clockSession === session) party.showOutputClock(clock);
  } finally {
    clockPending = false;
  }
}

// This refreshes diagnostics. Audio playback and its ramps stay on the audio hardware clock.
setInterval(() => void measureOutputClock(), 2_000);
api.party.onStatus((status) => {
  const update = ++djSetUpdate;
  const previous = clockSession;
  clockSession = status.state === 'live' && status.djSet && status.mode?.kind === 'lan' ? status.sessionCode : null;
  if (clockSession !== previous) party.showOutputClock(null);
  if (status.state === 'live' && status.djSet) {
    void engine.setDjSet(status.djSet.lookaheadMs / 1000).then(() => {
      if (update !== djSetUpdate) return;
      if (status.djSet?.delayMs != null) engine.rampDjSet(status.djSet.delayMs / 1000);
      if (clockSession !== previous) void measureOutputClock();
    }).catch((error: unknown) => {
      if (update === djSetUpdate) party.showAudioError(`Cannot play the DJ set: ${String(error)}`);
    });
  } else {
    void engine.setDjSet(null);
  }
});

if (info.smokeTest) {
  api.smoke.report(await runSmokeTest(api, engine));
}

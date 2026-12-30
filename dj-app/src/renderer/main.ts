import type { DjApi } from '../shared/ipc.ts';
import { AudioEngine } from './audio/engine.ts';
import { ProgramSender } from './audio/program-sender.ts';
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
music.onActiveChange((count) => party.showMusicInputs(count));
const network = h('details', { class: 'step folded' },
  h('summary', {}, h('span', {}, 'Setup'), party.networkSummary), party.network);
network.addEventListener('toggle', () => { if (network.open) void party.refreshOutputs(); });
navigator.mediaDevices.addEventListener('devicechange', () => void party.refreshOutputs());
// Diagnostics: every phone's connection and last plan, for when a speaker misbehaves.
const connectionsHint = h('p', { class: 'muted' }, 'Start the party to see each phone\'s connection.');
const connections = h('details', { class: 'step folded' },
  h('summary', {}, h('span', {}, 'Connections')), h('div', {}, connectionsHint, party.connections));
api.party.onStatus((status) => { connectionsHint.hidden = status.state === 'live'; });
document.getElementById('app')!.append(
  party.bar,
  h('div', { class: 'flow' },
    h('section', { class: 'step' }, h('h2', {}, 'Music in'), music.music),
    h('section', { class: 'step' }, h('h2', {}, 'Speakers'), party.speakers),
    network,
    connections,
    h('details', { class: 'step folded' }, h('summary', {}, h('span', {}, 'Spectrum')), music.spectrum),
    h('footer', { class: 'muted', title: `Electron ${info.electron} · Chromium ${info.chrome} · ${info.platform}` }, `projX DJ Set ${info.version}`)),
);

// The DJ set through this computer (docs/PROTOCOL.md §10.7): it plays while the party is live and moves
// to each delay its plans accept, along the §9.6 ramp.
let djSetUpdate = 0;
let clockSession: string | null = null;
// Its program goes to the speakers of a LAN party, whose clock the DJ set's output is stamped on (§10.8).
const program = new ProgramSender(engine, api, (error) => party.showAudioError(`Speakers are not receiving the music: ${error.message}`));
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
  if (clockSession !== previous || clockSession === null) program.stop();
  if (status.state === 'live' && status.djSet) {
    void engine.setDjSet(status.djSet.lookaheadMs / 1000, status.programLayout ?? 'mono').then(() => {
      if (update !== djSetUpdate) return;
      if (status.djSet?.delayMs != null) engine.rampDjSet(status.djSet.delayMs / 1000);
      if (clockSession !== previous) void measureOutputClock();
      const host = status.peers.find((peer) => peer.role === 'host');
      // The smoke test drives the encoder itself first.
      if (clockSession && host && !info.smokeTest) program.start(host.peerId);
    }).catch((error: unknown) => {
      if (update === djSetUpdate) party.showAudioError(`Cannot play the DJ set: ${String(error)}`);
    });
  } else {
    void engine.setDjSet(null);
  }
});

if (info.smokeTest) {
  api.smoke.report(await runSmokeTest(api, engine, program));
}

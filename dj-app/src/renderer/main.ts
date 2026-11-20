import type { DjApi } from '../shared/ipc.ts';
import { AudioEngine } from './audio/engine.ts';
import { runSmokeTest } from './smoke.ts';
import { h } from './ui/dom.ts';
import { renderMusic } from './ui/inputs-panel.ts';
import { renderParty } from './ui/party-panel.ts';

declare global {
  interface Window {
    appxDj: DjApi;
  }
}

const api = window.appxDj;
const info = await api.app.info();
const engine = new AudioEngine();

// One column, top to bottom: status bar, music in, speakers; setup and analysis stay folded away
// so a busy DJ in a dark booth sees only what matters mid-set.
const party = renderParty(api);
const music = renderMusic(engine);
document.getElementById('app')!.append(
  party.bar,
  h('div', { class: 'flow' },
    h('section', { class: 'step' }, h('h2', {}, 'Music in'), music.music),
    h('section', { class: 'step' }, h('h2', {}, 'Speakers'), party.speakers),
    h('details', { class: 'step folded' },
      h('summary', {}, h('span', {}, 'Network'), party.networkSummary), party.network),
    h('details', { class: 'step folded' }, h('summary', {}, h('span', {}, 'Spectrum')), music.spectrum),
    h('footer', { class: 'muted' }, `AppX DJ Set ${info.version} · Electron ${info.electron} · ${info.platform}`)),
);

// The DJ set through this computer (docs/PROTOCOL.md §10.7): it plays while the party is live and moves
// to each delay its plans accept, along the §9.6 ramp.
let djSetUpdate = 0;
api.party.onStatus((status) => {
  const update = ++djSetUpdate;
  if (status.state === 'live' && status.djSet) {
    void engine.setDjSet(status.djSet.lookaheadMs / 1000).then(() => {
      if (update === djSetUpdate && status.djSet?.delayMs != null) engine.rampDjSet(status.djSet.delayMs / 1000);
    });
  } else {
    void engine.setDjSet(null);
  }
});

if (info.smokeTest) {
  api.smoke.report(await runSmokeTest(api, engine));
}

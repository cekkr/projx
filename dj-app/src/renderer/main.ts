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

if (info.smokeTest) {
  api.smoke.report(await runSmokeTest(api, engine));
}

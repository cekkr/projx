import type { DjApi } from '../shared/ipc.ts';
import { AudioEngine } from './audio/engine.ts';
import { runSmokeTest } from './smoke.ts';
import { h } from './ui/dom.ts';
import { renderInputsPanel } from './ui/inputs-panel.ts';
import { renderPartyPanel } from './ui/party-panel.ts';

declare global {
  interface Window {
    appxDj: DjApi;
  }
}

const api = window.appxDj;
const info = await api.app.info();
const engine = new AudioEngine();

const partyPanel = h('section', { class: 'panel' });
const inputsPanel = h('section', { class: 'panel wide' });
document.getElementById('app')!.append(
  h('header', {}, h('h1', {}, 'AppX DJ'), h('span', { class: 'muted' }, `v${info.version} · Electron ${info.electron} · ${info.platform}`)),
  h('div', { class: 'grid' }, partyPanel, inputsPanel),
);
renderPartyPanel(partyPanel, api);
renderInputsPanel(inputsPanel, engine);

if (info.smokeTest) {
  api.smoke.report(await runSmokeTest(api, engine));
}

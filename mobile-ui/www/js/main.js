import { createBridge } from './bridge.js';
import { createPartySource } from './party.js';
import { renderPlayer } from './views/player.js';
import { renderSettings } from './views/settings.js';

const routes = {
  '': renderPlayer,
  settings: renderSettings,
};

const bridge = createBridge();
const party = createPartySource(bridge);
// Kept in memory only (no persistence): auto-join preference and the parties left during this visit.
const player = { autoJoin: true, declined: new Set() };
const root = document.getElementById('app');
let cleanup;

function route() {
  const name = location.hash.replace(/^#\/?/, '');
  const render = routes[name] ?? renderPlayer;
  cleanup?.();
  root.replaceChildren();
  cleanup = render(root, { bridge, party, player });
}

window.addEventListener('hashchange', route);
route();

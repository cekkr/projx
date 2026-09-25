import { createBridge } from './bridge.js';
import { renderHost } from './views/host.js';
import { renderRoles } from './views/roles.js';
import { renderSpeaker } from './views/speaker.js';

const routes = {
  '': renderRoles,
  host: renderHost,
  speaker: renderSpeaker,
};

const bridge = createBridge();
const root = document.getElementById('app');

function route() {
  const name = location.hash.replace(/^#\/?/, '');
  const render = routes[name] ?? renderRoles;
  root.replaceChildren();
  render(root, { bridge });
}

window.addEventListener('hashchange', route);
route();

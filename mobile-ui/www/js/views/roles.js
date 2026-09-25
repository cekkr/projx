import { h } from '../dom.js';
import { describeError } from '../format.js';

/** Role picker: the first screen of the app. */
export function renderRoles(root, { bridge }) {
  const footer = h('p', { class: 'muted' }, ' ');

  root.append(
    h('h1', {}, 'AppX'),
    h('h2', {}, "Choose this device's role"),
    h('a', { class: 'card', href: '#/host' },
      h('div', { class: 'card-title' }, 'Be the DJ'),
      h('div', { class: 'muted' }, 'Host a session and play music through every connected speaker.')),
    h('a', { class: 'card', href: '#/speaker' },
      h('div', { class: 'card-title' }, 'Be a speaker'),
      h('div', { class: 'muted' }, "Join a DJ's session and play in sync through this device.")),
    footer,
  );

  bridge.call('app.info').then(
    (info) => footer.replaceChildren(`AppX ${info.appVersion} · ${info.platform} · bridge v${info.bridgeVersion}`),
    (error) => footer.replaceChildren(describeError(error)),
  );
}

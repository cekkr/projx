import { backLink, h } from '../dom.js';
import { describeError } from '../format.js';

/** Settings: auto-join preference, the future phone DJ mode, privacy notes, and app info. */
export function renderSettings(root, { bridge, player }) {
  const autoJoin = h('input', { type: 'checkbox', role: 'switch', checked: player.autoJoin });
  autoJoin.addEventListener('change', () => {
    player.autoJoin = autoJoin.checked;
    // Turning auto-join back on also forgets the parties the user left during this visit.
    if (autoJoin.checked) player.declined.clear();
  });
  const about = h('p', { class: 'muted' }, ' ');

  root.append(
    backLink(),
    h('h1', {}, 'Settings'),
    h('h2', {}, 'Playing'),
    h('label', { class: 'card switch-row' },
      h('span', {},
        h('span', { class: 'card-title' }, 'Join automatically'),
        h('span', { class: 'muted' }, 'Join the nearest party in reach without asking.')),
      autoJoin),
    h('h2', {}, 'DJ mode'),
    h('div', { class: 'card' },
      h('div', { class: 'row' }, h('span', { class: 'card-title' }, 'Host a party from this phone'), h('span', { class: 'badge' }, 'Coming later')),
      h('p', { class: 'muted' }, 'To DJ today, use the projX DJ desktop app. Phones join its parties as speakers.')),
    h('h2', {}, 'Privacy'),
    h('div', { class: 'card' },
      h('p', { class: 'muted' },
        'Finding parties uses your location. Lining up the sound uses short inaudible sound checks through the microphone. '
        + 'Both are processed only on this phone and never saved or uploaded: the party receives only results such as a delay.')),
    about,
  );

  bridge.call('app.info').then(
    (info) => about.replaceChildren(`projX ${info.appVersion} · ${info.platform} · bridge v${info.bridgeVersion}`),
    (error) => about.replaceChildren(describeError(error)),
  );
}

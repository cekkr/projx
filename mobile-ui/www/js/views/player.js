import { h } from '../dom.js';
import { describeError, formatDistance } from '../format.js';
import { describePlayer, POLL_INTERVAL_MS } from '../party.js';

const SYNC_LABELS = {
  joining: 'Connecting…',
  calibrating: 'Tuning in to the room…',
  in_sync: 'In sync',
};

/**
 * Home screen. Every phone is a player (speaker): it finds DJ sets nearby and joins the nearest one
 * in reach automatically, or lets the user pick one. Returns a cleanup function that stops polling.
 */
export function renderPlayer(root, { party, player }) {
  const heroBody = h('div', { class: 'hero-body' });
  const hero = h('section', { class: 'hero' }, h('div', { class: 'radar', 'aria-hidden': 'true' }, h('span'), h('span')), heroBody);
  const setList = h('ul', { class: 'sets' });
  const nearbySection = h('section', {}, h('h2', {}, 'Nearby parties'), setList,
    h('p', { class: 'muted' }, "Every phone that joins stretches its party's reach."));
  const codeInput = h('input', {
    type: 'text', maxlength: 6, autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false',
    'aria-label': 'Party code', placeholder: 'K7M2QX',
  });
  const codeForm = h('form', { class: 'code-form' }, codeInput, h('button', { type: 'submit' }, 'Join'));
  const codeSection = h('details', { class: 'code' }, h('summary', {}, 'Have a party code?'), codeForm);
  const status = h('p', { class: 'error', role: 'status' });
  const leaveButton = h('button', { type: 'button', class: 'secondary' }, 'Leave');
  leaveButton.addEventListener('click', () => void leave());

  let snapshot = null;
  let unsupported = false;
  let pendingCode = null;
  let generation = 0;
  let timer;
  let stopped = false;

  async function poll() {
    clearTimeout(timer);
    const current = ++generation;
    try {
      const next = await party.nearby();
      if (current !== generation || stopped) return;
      snapshot = next;
      status.textContent = '';
    } catch (error) {
      if (current !== generation || stopped) return;
      if (error?.code === 'unknown_method') {
        unsupported = true;
        draw();
        return;
      }
      status.textContent = describeError(error);
    }
    draw();
    const autoJoinCode = snapshot && !pendingCode ? describePlayer(snapshot, player).autoJoinCode : null;
    if (autoJoinCode) {
      void join(autoJoinCode);
    } else {
      timer = setTimeout(poll, POLL_INTERVAL_MS);
    }
  }

  async function join(sessionCode) {
    pendingCode = sessionCode;
    draw();
    try {
      await party.join(sessionCode);
    } catch (error) {
      // Do not retry the same party automatically; the user can still tap it.
      player.declined.add(sessionCode);
      status.textContent = describeError(error);
    }
    pendingCode = null;
    if (!stopped) await poll();
  }

  async function leave() {
    // Leaving means "let me choose": do not auto-join any party already on screen, only new ones.
    for (const set of [snapshot?.joined, ...(snapshot?.sets ?? [])]) {
      if (set) player.declined.add(set.sessionCode);
    }
    try {
      await party.leave();
    } catch (error) {
      status.textContent = describeError(error);
    }
    if (!stopped) await poll();
  }

  // Rebuild only when the content changes, so a tap is never lost to a redraw between polls.
  let heroKey = '';
  let setsKey = '';

  function draw() {
    const phase = unsupported ? 'unsupported' : snapshot ? describePlayer(snapshot, player).phase : 'locating';
    const pendingSet = pendingCode && snapshot?.sets.find((set) => set.sessionCode === pendingCode);
    const pendingName = pendingCode ? (pendingSet?.name ?? pendingCode) : null;
    const nextHeroKey = JSON.stringify([phase, pendingName, player.autoJoin, phase === 'joined' ? snapshot.joined : null]);
    if (nextHeroKey !== heroKey) {
      heroKey = nextHeroKey;
      hero.dataset.phase = pendingName ? 'pending' : phase;
      heroBody.replaceChildren(...heroContent(phase, pendingName));
    }
    nearbySection.hidden = unsupported || !snapshot || snapshot.sets.length === 0;
    codeSection.hidden = unsupported;
    const nextSetsKey = snapshot ? JSON.stringify([snapshot.sets, snapshot.joined?.sessionCode, pendingCode]) : '';
    if (nextSetsKey !== setsKey) {
      setsKey = nextSetsKey;
      drawSets();
    }
  }

  function heroContent(phase, pendingName) {
    if (pendingName) {
      return [h('p', { class: 'hero-title' }, `Joining ${pendingName}…`)];
    }
    switch (phase) {
      case 'unsupported':
        return [h('p', { class: 'hero-title' }, 'Coming soon'),
          h('p', { class: 'muted' }, "Finding and joining parties nearby isn't in this version of AppX yet.")];
      case 'joined': {
        const joined = snapshot.joined;
        return [
          h('p', { class: 'eyebrow' }, "You're a speaker at"),
          h('p', { class: 'hero-title' }, joined.name),
          h('p', { class: 'sync', 'data-sync': joined.sync }, SYNC_LABELS[joined.sync]),
          h('p', { class: 'muted' }, speakerCount(joined.speakerCount)),
          leaveButton,
        ];
      }
      case 'location_off':
        return [h('p', { class: 'hero-title' }, 'Location is off'),
          h('p', { class: 'muted' }, 'Turn on location so AppX can find parties around you, or join with a party code.')];
      case 'locating':
        return [h('p', { class: 'hero-title' }, 'Looking for parties nearby…'),
          h('p', { class: 'muted' }, 'AppX uses your location on this phone to find DJ sets around you.')];
      case 'nearby':
        return [h('p', { class: 'hero-title' }, 'Pick a party'),
          h('p', { class: 'muted' }, 'Tap a party in reach to become one of its speakers.')];
      case 'out_of_reach':
        return [h('p', { class: 'hero-title' }, 'Parties nearby are out of reach'),
          h('p', { class: 'muted' }, 'Get closer to one of their speakers. As more phones join, a party reaches farther.')];
      default:
        return [h('p', { class: 'hero-title' }, 'No parties nearby yet'),
          h('p', { class: 'muted' }, player.autoJoin
            ? "Keep AppX open: you'll join automatically when a DJ set starts near you."
            : 'Parties near you will appear here.')];
    }
  }

  function drawSets() {
    const joinedCode = snapshot.joined?.sessionCode;
    setList.replaceChildren(...snapshot.sets.map((set) => {
      const meta = [speakerCount(set.speakerCount), set.distanceMeters === null ? null : `${formatDistance(set.distanceMeters)} away`]
        .filter(Boolean).join(' · ');
      let action;
      if (set.sessionCode === joinedCode) {
        action = h('span', { class: 'badge', 'data-kind': 'playing' }, 'Playing');
      } else if (!set.reachable) {
        action = h('span', { class: 'badge' }, 'Too far');
      } else {
        action = h('button', { type: 'button', 'aria-label': `Join ${set.name}` }, 'Join');
        action.disabled = pendingCode !== null;
        action.addEventListener('click', () => void join(set.sessionCode));
      }
      return h('li', { class: 'set', 'data-reachable': String(set.reachable) },
        h('div', { class: 'set-main' }, h('span', { class: 'set-name' }, set.name), h('span', { class: 'muted' }, meta)),
        action);
    }));
  }

  codeForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const code = codeInput.value.trim().toUpperCase();
    if (!code || pendingCode) return;
    codeInput.value = '';
    codeSection.open = false;
    void join(code);
  });

  root.append(
    h('header', { class: 'top' },
      h('h1', {}, 'AppX'),
      h('a', { class: 'icon-link', href: '#/settings', 'aria-label': 'Settings' }, '⚙︎')),
    hero,
    status,
    nearbySection,
    codeSection,
    party.preview ? h('p', { class: 'preview-note' }, 'Browser preview · simulated parties') : null,
  );

  draw();
  void poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

function speakerCount(count) {
  return count === 1 ? '1 speaker' : `${count} speakers`;
}

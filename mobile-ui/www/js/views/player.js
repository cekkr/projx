import { createNetworkGraph } from '../network-graph.js';
import { mobileNetwork, selectedParty } from '../party-map.js';
import { h } from '../dom.js';
import { describeError, detailRows, formatDistance, softerHint } from '../format.js';
import { describePlayer, normalizePartyCode, POLL_INTERVAL_MS } from '../party.js';

const SYNC_LABELS = {
  joining: 'Connecting…',
  calibrating: 'Tuning in to the room…',
  in_sync: 'In sync',
  // Late for the stage's wavefront (docs/PROTOCOL.md §10.2): silent on purpose, not waiting.
  covered: 'Near the stage — the PA covers you here',
  // Silenced by the planner (docs/BRIDGE.md §4): someone else plays for these listeners.
  standby: 'Standing by — a speaker next to you plays for your group',
  no_signal: "Weak connection — the music can't reach this phone in time",
};

/** What the person holding the phone can do in each state. Display text only. */
const SYNC_GUIDANCE = {
  joining: 'Keep projX open.',
  calibrating: 'Keep the phone still with its speaker and microphone uncovered for a moment.',
  // Hearing safety (docs/PROTOCOL.md §9.4): plans only ever attenuate below the user's own volume.
  in_sync: 'Keep projX open and the speaker uncovered. projX never plays louder than your volume.',
  covered: "Enjoy the stage's sound. Stay connected: your phone joins in if it's needed here.",
  standby: "Stay connected: your phone joins in if it's needed here.",
  no_signal: 'Move nearer to other phones, or to better Wi-Fi or mobile signal.',
};

/** A second tap within this window is needed to leave, so a pocket tap never drops the phone out. */
const LEAVE_CONFIRM_MS = 4_000;

/**
 * Home screen. Every phone is a player (speaker): it finds DJ sets nearby and joins the nearest one
 * in reach automatically, or lets the user pick one. Returns a cleanup function that stops polling.
 */
export function renderPlayer(root, { party, player }) {
  // Only the status text is a live region; announcing the whole screen on every redraw is noise.
  const heroBody = h('div', { class: 'hero-body', 'aria-live': 'polite' });
  const graph = createNetworkGraph((id) => select(id.slice('party:'.length)));
  const mapNote = h('p', { class: 'map-note muted' });
  const selection = h('p', { class: 'map-selection' });
  const connectButton = h('button', { type: 'button', class: 'connect-party' }, 'Connect to party');
  connectButton.addEventListener('click', () => {
    const target = selectedParty(snapshot, selectedCode);
    if (target?.reachable) void join(target.sessionCode);
    else if (!unsupported) {
      codeSection.open = true;
      revealCode();
    }
  });
  const hero = h('section', { class: 'hero party-map' }, heroBody, graph.element, mapNote, selection, connectButton);
  const detailList = h('dl', { class: 'details' });
  const listenButton = h('button', { type: 'button', class: 'secondary' }, 'Hear the simulated venue');
  const audioStatus = h('p', { class: 'muted', role: 'status' });
  const audioControls = h('div', {}, listenButton, audioStatus);
  // Folded: the summary carries the one fact people ask about (why this phone lags the stage).
  const detailSummary = h('span', { class: 'summary-detail' });
  const detailSection = h('details', { class: 'card sound-check', 'aria-label': 'Sound check' },
    h('summary', {}, h('span', { class: 'summary-title' }, 'Sound check'), detailSummary), detailList, audioControls,
    h('p', { class: 'muted' }, 'Measured by your phone and the party. Nothing here needs setting.'));
  const setList = h('ul', { class: 'sets' });
  const nearbySection = h('section', {}, h('h2', {}, 'Nearby parties'), setList,
    h('p', { class: 'muted' }, "Every phone that joins stretches its party's reach."));
  const codeInput = h('input', {
    type: 'text', maxlength: 9, autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false',
    inputmode: 'text', enterkeyhint: 'go', 'aria-label': 'Party code', placeholder: 'K7M2QX',
  });
  const codeError = h('p', { class: 'error', role: 'alert' });
  const codeForm = h('form', { class: 'code-form', novalidate: true }, codeInput, h('button', { type: 'submit' }, 'Join'));
  const codeSection = h('details', { class: 'code' }, h('summary', {}, 'Have a party code?'), codeForm, codeError,
    h('p', { class: 'muted' }, 'The DJ sees the six-character code on their screen.'));
  const status = h('p', { class: 'error', role: 'status' });
  const leaveButton = h('button', { type: 'button', class: 'secondary connect-party' }, 'Leave party');
  hero.append(leaveButton);
  let leaveConfirmTimer;
  function resetLeaveConfirm() {
    clearTimeout(leaveConfirmTimer);
    leaveConfirmTimer = undefined;
    delete leaveButton.dataset.confirm;
  }
  leaveButton.addEventListener('click', () => {
    if (!leaveButton.dataset.confirm) {
      leaveButton.dataset.confirm = 'true';
      leaveConfirmTimer = setTimeout(() => { resetLeaveConfirm(); draw(); }, LEAVE_CONFIRM_MS);
      draw();
      return;
    }
    resetLeaveConfirm();
    void leave();
  });

  let snapshot = party.snapshot ?? null;
  let stale = party.stale === true;
  let unsupported = false;
  let pendingCode = null;
  let leaving = false;
  let selectedCode = null;

  function select(code) {
    if (pendingCode || leaving || snapshot?.joined) return;
    selectedCode = code;
    draw();
  }
  let generation = 0;
  let timer;
  let stopped = false;
  let audioGeneration = 0;
  let audioTimer;
  let audioActive = false;

  function resetAudio() {
    clearTimeout(audioTimer);
    audioActive = false;
    listenButton.textContent = 'Hear the simulated venue';
    audioStatus.textContent = '';
  }

  function stopAudio() {
    if (!audioActive) return;
    ++audioGeneration;
    resetAudio();
    void party.stopListening().catch(() => undefined);
  }

  listenButton.addEventListener('click', async () => {
    if (audioActive) {
      stopAudio();
      return;
    }
    if (audioControls.hidden || !party.listen) return;
    const request = ++audioGeneration;
    audioActive = true;
    listenButton.textContent = 'Stop venue audio';
    audioStatus.textContent = 'Rendering the venue…';
    try {
      await party.listen();
      if (request !== audioGeneration) return;
      audioStatus.textContent = 'Playing the simulated set with room noise.';
      audioTimer = setTimeout(resetAudio, 4_000);
    } catch (error) {
      if (request !== audioGeneration) return;
      resetAudio();
      audioStatus.textContent = describeError(error);
    }
  });
  const stopWhenHidden = () => { if (document.hidden) stopAudio(); };
  document.addEventListener('visibilitychange', stopWhenHidden);

  function revealCode() {
    if (stopped || !codeSection.open) return;
    codeInput.focus({ preventScroll: true });
    codeForm.scrollIntoView({ block: 'nearest' });
  }
  codeSection.addEventListener('toggle', () => {
    if (codeSection.open && !codeSection.contains(document.activeElement)) revealCode();
  });

  async function poll() {
    clearTimeout(timer);
    const current = ++generation;
    try {
      const next = await party.nearby();
      if (current !== generation || stopped) return;
      if (snapshot?.joined?.sessionCode !== next.joined?.sessionCode) stopAudio();
      snapshot = next;
      stale = false;
      status.textContent = '';
    } catch (error) {
      if (current !== generation || stopped) return;
      stale = true;
      stopAudio();
      if (error?.code === 'unknown_method') {
        unsupported = true;
        snapshot = null;
        draw();
        return;
      }
      status.textContent = describeError(error);
    }
    draw();
    const autoJoinCode = snapshot && !stale && !pendingCode ? describePlayer(snapshot, player).autoJoinCode : null;
    if (autoJoinCode) {
      void join(autoJoinCode);
    } else {
      timer = setTimeout(poll, POLL_INTERVAL_MS);
    }
  }

  async function join(sessionCode) {
    if (stopped || pendingCode || leaving || unsupported) return;
    clearTimeout(timer);
    ++generation;
    pendingCode = sessionCode;
    status.textContent = '';
    draw();
    try {
      await party.join(sessionCode);
      if (stopped) return;
    } catch (error) {
      if (stopped) return;
      pendingCode = null;
      // Do not retry the same party automatically; the user can still tap it.
      player.declined.add(sessionCode);
      status.textContent = describeError(error);
      draw();
      timer = setTimeout(poll, POLL_INTERVAL_MS);
      return;
    }
    pendingCode = null;
    if (!stopped) await poll();
  }

  async function leave() {
    if (stopped || pendingCode || leaving) return;
    leaving = true;
    stopAudio();
    clearTimeout(timer);
    ++generation;
    draw();
    // Leaving means "let me choose": do not auto-join any party already on screen, only new ones.
    for (const set of [snapshot?.joined, ...(snapshot?.sets ?? [])]) {
      if (set) player.declined.add(set.sessionCode);
    }
    try {
      await party.leave();
    } catch (error) {
      if (stopped) return;
      status.textContent = describeError(error);
      leaving = false;
      draw();
      timer = setTimeout(poll, POLL_INTERVAL_MS);
      return;
    }
    leaving = false;
    if (snapshot) snapshot = { ...snapshot, joined: null };
    if (!stopped) {
      draw();
      await poll();
    }
  }

  // Rebuild only when the content changes, so a tap is never lost to a redraw between polls.
  let heroKey = '';
  let setsKey = '';
  let detailsKey = '';

  function draw() {
    const phase = unsupported ? 'unsupported' : snapshot ? describePlayer(snapshot, player).phase : 'locating';
    const pendingSet = pendingCode && snapshot?.sets.find((set) => set.sessionCode === pendingCode);
    const pendingName = pendingCode ? (pendingSet?.name ?? pendingCode) : null;
    const nextHeroKey = JSON.stringify([phase, pendingName, player.autoJoin, stale, phase === 'joined' ? snapshot.joined : null]);
    if (nextHeroKey !== heroKey) {
      heroKey = nextHeroKey;
      hero.dataset.phase = pendingName ? 'pending' : phase;
      heroBody.replaceChildren(...heroContent(phase, pendingName));
    }
    const target = selectedParty(snapshot, selectedCode);
    const mapSnapshot = snapshot && (leaving || pendingCode) ? { ...snapshot, joined: null } : snapshot;
    graph.update(mobileNetwork(unsupported ? null : mapSnapshot, target?.sessionCode), target && !snapshot?.joined ? `party:${target.sessionCode}` : null);
    // Positions are schematic (never measured location), and only phones near you have names.
    mapNote.textContent = snapshot?.joined
      ? (snapshot.joined.peerMap ? 'Phones near you · others counted · not to scale' : 'Speakers counted · not to scale')
      : snapshot?.sets.length ? `${snapshot.sets.length > 4 ? 'Closest 4 parties' : 'Parties near you'} · not to scale` : '';
    mapNote.hidden = !mapNote.textContent;
    selection.textContent = snapshot?.joined || unsupported ? '' : target
      ? `${target.name} · ${target.reachable ? 'In reach' : 'Out of reach'}` : '';
    selection.hidden = !selection.textContent;
    connectButton.hidden = !!snapshot?.joined;
    connectButton.disabled = unsupported || !!pendingCode || leaving || (!!target && !target.reachable);
    connectButton.textContent = pendingCode ? 'Connecting…' : unsupported ? 'Discovery coming soon' : 'Connect to party';
    connectButton.setAttribute('aria-label', target ? `Connect to party: ${target.name}` : 'Connect to party');
    if (!snapshot?.joined || leaving) resetLeaveConfirm();
    leaveButton.hidden = !snapshot?.joined;
    leaveButton.disabled = leaving || !!pendingCode;
    leaveButton.textContent = leaving ? 'Leaving…' : leaveButton.dataset.confirm ? 'Tap again to leave' : 'Leave party';
    codeInput.disabled = !!pendingCode || leaving;
    codeForm.querySelector('button').disabled = !!pendingCode || leaving;
    nearbySection.hidden = !!snapshot?.joined || unsupported || !snapshot || snapshot.sets.length === 0;
    // A joined phone switches parties by leaving first; the code fallback is for finding one.
    codeSection.hidden = unsupported || !!snapshot?.joined;
    const details = !stale && !leaving ? snapshot?.joined?.details : null;
    const rows = detailRows(details);
    audioControls.hidden = details?.simulatorAudio !== true || !party.listen || !party.stopListening;
    detailSection.hidden = rows.length === 0 && audioControls.hidden;
    const nextDetailsKey = JSON.stringify(rows);
    if (nextDetailsKey !== detailsKey) {
      detailsKey = nextDetailsKey;
      detailList.replaceChildren(...rows.flatMap((row) => [h('dt', {}, row.label), h('dd', {}, row.value)]));
      detailSummary.textContent = rows.find((row) => row.label === 'Plays')?.value ?? '';
    }
    const nextSetsKey = snapshot ? JSON.stringify([snapshot.sets, snapshot.joined?.sessionCode, pendingCode, target?.sessionCode]) : '';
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
          h('p', { class: 'muted' }, "Finding and joining parties nearby isn't in this version of projX yet.")];
      case 'joined': {
        const joined = snapshot.joined;
        const hint = !stale && joined.sync === 'in_sync' ? softerHint(joined.details) : null;
        return [
          h('p', { class: 'eyebrow' }, "You're a speaker at"),
          h('p', { class: 'hero-title' }, joined.name),
          h('p', { class: 'sync', 'data-sync': stale ? 'joining' : joined.sync }, stale ? 'Checking party connection…' : SYNC_LABELS[joined.sync]),
          ...(hint ? [h('p', { class: 'hint' }, hint)] : []),
          h('p', { class: 'guidance' }, stale ? 'Keep projX open; it reconnects by itself.' : SYNC_GUIDANCE[joined.sync]),
          h('p', { class: 'muted' }, speakerCount(joined.speakerCount)),
        ];
      }
      case 'location_off':
        return [h('p', { class: 'hero-title' }, 'Location is off'),
          h('p', { class: 'muted' }, 'Turn on location so projX can find parties around you, or join with a party code.')];
      case 'locating':
        return [h('p', { class: 'hero-title' }, 'Looking for parties nearby…'),
          h('p', { class: 'muted' }, 'projX uses your location on this phone to find DJ sets around you.')];
      case 'nearby':
        return [h('p', { class: 'hero-title' }, 'Pick a party'),
          h('p', { class: 'muted' }, 'Select a party, then connect to become one of its speakers.')];
      case 'out_of_reach':
        return [h('p', { class: 'hero-title' }, 'Parties nearby are out of reach'),
          h('p', { class: 'muted' }, 'Get closer to one of their speakers. As more phones join, a party reaches farther.')];
      default:
        return [h('p', { class: 'hero-title' }, 'No parties nearby yet'),
          h('p', { class: 'muted' }, player.autoJoin
            ? "Keep projX open: you'll join automatically when a DJ set starts near you."
            : 'Parties near you will appear here.')];
    }
  }

  function drawSets() {
    const focusedCode = setList.contains(document.activeElement) ? document.activeElement?.getAttribute('data-session-code') : null;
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
        const selected = selectedParty(snapshot, selectedCode)?.sessionCode === set.sessionCode;
        action = h('button', { type: 'button', class: 'secondary', 'aria-label': `Select ${set.name}`, 'aria-pressed': String(selected), 'data-session-code': set.sessionCode }, selected ? 'Selected' : 'Select');
        action.disabled = pendingCode !== null;
        action.addEventListener('click', () => select(set.sessionCode));
      }
      return h('li', { class: 'set', 'data-reachable': String(set.reachable) },
        h('div', { class: 'set-main' }, h('span', { class: 'set-name' }, set.name), h('span', { class: 'muted' }, meta)),
        action);
    }));
    if (focusedCode) [...setList.querySelectorAll('[data-session-code]')].find((button) => button.getAttribute('data-session-code') === focusedCode)?.focus();
  }

  codeInput.addEventListener('input', () => { codeError.textContent = ''; });
  codeForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (pendingCode || leaving) return;
    const code = normalizePartyCode(codeInput.value);
    if (!code) {
      codeError.textContent = 'A party code has six letters and numbers, like K7M2QX.';
      codeInput.focus();
      return;
    }
    codeInput.value = '';
    codeError.textContent = '';
    codeSection.open = false;
    void join(code);
  });

  root.append(
    h('header', { class: 'top' },
      h('h1', {}, 'projX'),
      h('a', { class: 'icon-link', href: '#/settings', 'aria-label': 'Settings' }, '•••')),
    hero,
    status,
    detailSection,
    nearbySection,
    codeSection,
  );
  if (party.preview) root.append(h('p', { class: 'preview-note' }, 'Browser preview · simulated parties'));

  draw();
  void poll();
  return () => {
    stopped = true;
    ++generation;
    clearTimeout(timer);
    resetLeaveConfirm();
    stopAudio();
    document.removeEventListener('visibilitychange', stopWhenHidden);
  };
}

function speakerCount(count) {
  return count === 1 ? '1 speaker' : `${count} speakers`;
}

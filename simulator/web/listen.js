// The dashboard's listening panel: plays a track as a listener at one point of the venue hears it.
// The simulator renders each playing speaker's stereo impulse response there (/api/listen); this file
// only plays the track through them with Web Audio (one convolver per speaker, its arrival offset,
// a mute, and the dropouts its delivery would cause) and computes no acoustics itself. Tracks stream
// through an audio element: the local track the simulator was started with (--music, any length),
// Apple Music previews it fetches on request (/api/music/random), or a file picked here.

const FADE_S = 0.08;
/**
 * A new chain carries sound this long after its arrival offset: half the simulator's band filters
 * (4 095 taps at 48 kHz, world/auralize.ts), the largest interaural delay, and a margin.
 */
const FILTER_READY_S = 2_047 / 48_000 + 0.00066 + 0.05;
/** How far ahead delivery dropouts are scheduled, and how often, seconds. */
const LOOKAHEAD_S = 2;
const TICK_MS = 500;

const MODES = [
  ['planned', 'As planned (§9 plans the devices accepted)'],
  ['pa', 'The PA alone'],
  ['none', 'No alignment (everyone at once)'],
  ['estimated', 'Estimated calibration (§3, one point)'],
  ['ideal', 'Ideal (true) alignment'],
];

/**
 * Builds the panel in `root`. `h` builds DOM, `api` calls the simulator, `getState` returns the last
 * /api/state, `onChange` redraws the map (the listener's marker).
 */
export function createListenPanel({ root, h, api, getState, onChange }) {
  let point = null;
  let track = null;
  let audioContext = null;
  let mono = null;
  let master = null;
  let playing = false;
  let startedAt = 0;
  let chains = [];
  let responses = null;
  let responsesKey = '';
  const muted = new Set();
  let timer = null;
  let loading = 0;
  let localTrack = null;
  let fileUrl = null;
  // The track streams through an audio element, so an hour-long file needs no decoding up front.
  const player = new Audio();
  player.loop = true;
  player.preload = 'auto';

  const status = h('p', { class: 'muted listen-status', role: 'status' });
  const trackLine = h('p', { class: 'listen-track' }, 'No track yet.');
  const localButton = h('button', { type: 'button', hidden: true }, 'Local track');
  const randomButton = h('button', { type: 'button', class: 'secondary' }, 'Random Apple Music track');
  const fileInput = h('input', { type: 'file', accept: 'audio/*', class: 'listen-file' });
  const playButton = h('button', { type: 'button', disabled: true }, 'Play');
  const jumpButton = h('button', { type: 'button', class: 'secondary', disabled: true }, 'Random point');
  const seek = h('input', { type: 'range', min: '0', max: '1', step: '1', value: '0', disabled: true, class: 'listen-seek', 'aria-label': 'Position in the track' });
  const clock = h('span', { class: 'muted listen-clock' }, '');
  const mode = h('select', {}, MODES.map(([value, label]) => h('option', { value }, label)));
  const volume = h('input', { type: 'range', min: '0', max: '1', step: '0.01', value: '0.7', 'aria-label': 'Volume' });
  const where = h('p', { class: 'muted' });
  const toFloor = h('button', { type: 'button', class: 'secondary' }, 'Dance floor');
  const toSelected = h('button', { type: 'button', class: 'secondary' }, 'At the selected device');
  const speakerList = h('ul', { class: 'listen-speakers' });

  root.append(
    h('p', { class: 'muted' }, 'Hear the venue: the track plays from every speaker with its planned delay, as a listener standing at the marker hears it (direct sound, walls, the ground, per-band levels, and delivery dropouts). Click empty ground on the map to move the listener.'),
    h('div', { class: 'listen-row' }, localButton, randomButton, h('label', { class: 'listen-file-label' }, 'or a file ', fileInput)),
    trackLine,
    h('div', { class: 'listen-row' }, playButton, jumpButton, h('label', {}, 'Volume ', volume)),
    h('div', { class: 'listen-row' }, seek, clock),
    h('label', { class: 'listen-mode' }, 'Speakers play ', mode),
    h('div', { class: 'listen-row' }, h('span', { class: 'muted' }, 'Listener:'), toFloor, toSelected),
    where,
    speakerList,
    status,
  );

  function setStatus(text) {
    status.textContent = text;
  }

  // ---- tracks ------------------------------------------------------------------------------

  /** Points the player at a track and waits until its length is known. */
  async function loadTrack(meta, src) {
    const ticket = ++loading;
    setStatus('Loading the track…');
    const resume = playing;
    try {
      player.src = src;
      await new Promise((resolve, reject) => {
        player.addEventListener('loadedmetadata', resolve, { once: true });
        player.addEventListener('error', () => reject(new Error('the browser cannot play it')), { once: true });
      });
      if (ticket !== loading) return;
      track = meta;
      renderTrack();
      playButton.disabled = false;
      jumpButton.disabled = false;
      seek.disabled = false;
      seek.max = String(Math.floor(player.duration));
      tick();
      setStatus('');
      if (resume) await play();
    } catch (error) {
      if (ticket === loading) setStatus(`Could not load a track: ${error.message}`);
    }
  }

  function renderTrack() {
    if (!track) return trackLine.replaceChildren('No track yet.');
    const parts = [h('strong', {}, track.title)];
    if (track.artist) parts.push(` — ${track.artist}`);
    if (track.album) parts.push(h('span', { class: 'muted' }, ` · ${track.album}`));
    const length = Number.isFinite(player.duration) ? clockText(player.duration) : '';
    parts.push(h('br'), h('span', { class: 'muted' }, [track.source || 'File', length].filter(Boolean).join(', ')));
    if (track.pageUrl) parts.push(' · ', h('a', { href: track.pageUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Listen on Apple Music'));
    trackLine.replaceChildren(...parts);
  }

  function clockText(seconds) {
    const whole = Math.max(0, Math.floor(seconds));
    const hours = Math.floor(whole / 3600);
    const minutes = Math.floor((whole % 3600) / 60);
    const rest = String(whole % 60).padStart(2, '0');
    return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
  }

  localButton.addEventListener('click', () => {
    if (localTrack) void loadTrack(localTrack, `/api/music/audio?id=${encodeURIComponent(localTrack.id)}`);
  });

  randomButton.addEventListener('click', async () => {
    randomButton.disabled = true;
    try {
      setStatus('Asking Apple Music for a track…');
      const meta = await api('/api/music/random', {});
      await loadTrack(meta, `/api/music/audio?id=${encodeURIComponent(meta.id)}`);
    } catch (error) {
      setStatus(`Could not load a track: ${error.message}`);
    } finally {
      randomButton.disabled = false;
    }
  });

  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    if (fileUrl) URL.revokeObjectURL(fileUrl);
    fileUrl = URL.createObjectURL(file);
    void loadTrack({ title: file.name, artist: '', album: '', source: 'File on this computer', pageUrl: null }, fileUrl);
  });

  jumpButton.addEventListener('click', () => {
    if (Number.isFinite(player.duration)) player.currentTime = Math.random() * Math.max(0, player.duration - 30);
    tick();
  });
  let seeking = false;
  seek.addEventListener('input', () => {
    seeking = true;
    clock.textContent = `${clockText(Number(seek.value))} / ${clockText(player.duration)}`;
  });
  seek.addEventListener('change', () => {
    seeking = false;
    player.currentTime = Number(seek.value);
  });

  /** Keeps the position display current. */
  function tick() {
    if (!Number.isFinite(player.duration)) return;
    if (!seeking) seek.value = String(Math.floor(player.currentTime));
    clock.textContent = `${clockText(player.currentTime)} / ${clockText(player.duration)}`;
  }
  player.addEventListener('timeupdate', tick);

  // A track the simulator was started with (--music) is ready to play at once.
  void api('/api/music/local').then((meta) => {
    localTrack = meta;
    localButton.hidden = false;
    localButton.textContent = `Local: ${meta.title}`;
    if (!track) void loadTrack(meta, `/api/music/audio?id=${encodeURIComponent(meta.id)}`);
  }, () => {});

  // ---- audio -------------------------------------------------------------------------------

  function ensureContext() {
    if (audioContext) return;
    audioContext = new AudioContext({ sampleRate: 48_000 });
    // The program is mono, as a PA plays it; the stereo comes from where each copy arrives from.
    mono = audioContext.createGain();
    mono.channelCount = 1;
    mono.channelCountMode = 'explicit';
    mono.channelInterpretation = 'speakers';
    audioContext.createMediaElementSource(player).connect(mono);
    master = audioContext.createGain();
    master.gain.value = Number(volume.value);
    // A limiter: many speakers in step add up, and an echo on top must not clip.
    const limiter = audioContext.createDynamicsCompressor();
    limiter.threshold.value = -6;
    limiter.knee.value = 6;
    limiter.ratio.value = 12;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.15;
    master.connect(limiter).connect(audioContext.destination);
  }

  async function play() {
    if (!track) return;
    ensureContext();
    await audioContext.resume();
    await player.play();
    playing = true;
    startedAt = audioContext.currentTime;
    playButton.textContent = 'Stop';
    await updateResponses(true);
    clearInterval(timer);
    timer = setInterval(scheduleDropouts, TICK_MS);
  }

  function stop() {
    player.pause();
    playing = false;
    clearInterval(timer);
    timer = null;
    playButton.textContent = 'Play';
  }

  playButton.addEventListener('click', () => {
    if (playing) stop();
    else void play().catch((error) => setStatus(`Could not play: ${error.message}`));
  });
  volume.addEventListener('input', () => {
    if (master) master.gain.setTargetAtTime(Number(volume.value), audioContext.currentTime, 0.02);
  });

  function decode(base64) {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    return new Float32Array(bytes.buffer);
  }

  /**
   * Swaps in a new set of speaker chains. A new chain is silent until its delay line and its filters
   * hold sound (its arrival offset, plus the band filters' half length), so each speaker cross-fades
   * from its old chain only then; a speaker that stopped playing fades out at once.
   */
  function connectResponses() {
    if (!audioContext || !responses) return;
    const now = audioContext.currentTime;
    const readyAt = (speaker) => now + speaker.offsetMs / 1000 + FILTER_READY_S;
    const incoming = new Map(responses.speakers.map((speaker) => [speaker.deviceId, speaker]));
    let lastFade = now;
    for (const chain of chains) {
      const next = incoming.get(chain.speaker.deviceId);
      const at = next ? readyAt(next) : now;
      lastFade = Math.max(lastFade, at);
      chain.out.gain.setTargetAtTime(0, at, FADE_S / 3);
    }
    const old = chains;
    setTimeout(() => {
      for (const chain of old) {
        mono.disconnect(chain.delay);
        chain.out.disconnect();
      }
    }, (lastFade - now + 0.5) * 1000);
    chains = responses.speakers.map((speaker) => {
      const left = decode(speaker.left);
      const right = decode(speaker.right);
      const ir = audioContext.createBuffer(2, Math.max(left.length, right.length), responses.sampleRate);
      ir.copyToChannel(left, 0);
      ir.copyToChannel(right, 1);
      const delay = audioContext.createDelay(10);
      delay.delayTime.value = speaker.offsetMs / 1000;
      const convolver = audioContext.createConvolver();
      convolver.normalize = false;
      convolver.buffer = ir;
      const dropouts = audioContext.createGain();
      const out = audioContext.createGain();
      out.gain.value = 0;
      out.gain.setTargetAtTime(muted.has(speaker.deviceId) ? 0 : 1, readyAt(speaker), FADE_S / 3);
      mono.connect(delay);
      delay.connect(convolver).connect(dropouts).connect(out).connect(master);
      return { speaker, delay, dropouts, out, scheduled: new Set() };
    });
    scheduleDropouts();
  }

  /** Mutes each phone while its program is frozen in the delivery run, repeating every run. */
  function scheduleDropouts() {
    if (!audioContext || !playing || !responses?.playS) return;
    const now = audioContext.currentTime;
    const period = responses.playS;
    for (const chain of chains) {
      for (const [start, end] of chain.speaker.freezes) {
        const first = Math.floor((now - startedAt - end) / period);
        for (let k = Math.max(0, first); ; k++) {
          const at = startedAt + k * period + start + chain.speaker.offsetMs / 1000;
          if (at > now + LOOKAHEAD_S) break;
          const key = `${k}:${start}`;
          if (at < now || chain.scheduled.has(key)) continue;
          chain.scheduled.add(key);
          chain.dropouts.gain.setTargetAtTime(0, at, 0.004);
          chain.dropouts.gain.setTargetAtTime(1, at + (end - start), 0.01);
        }
      }
    }
  }

  // ---- the listener ------------------------------------------------------------------------

  async function updateResponses(force = false) {
    const state = getState();
    if (!state || !point) return;
    const key = `${state.version}|${mode.value}|${point.x}|${point.y}`;
    if (!force && key === responsesKey) return;
    responsesKey = key;
    setStatus('Rendering what the listener hears…');
    try {
      const view = await api(`/api/listen?x=${point.x}&y=${point.y}&mode=${mode.value}`);
      if (key !== responsesKey) return;
      responses = view;
      renderSpeakers();
      connectResponses();
      setStatus('');
    } catch (error) {
      setStatus(`Could not render: ${error.message}`);
    }
  }

  function renderSpeakers() {
    const facing = responses ? ` Facing the PA (${responses.facingDeg}°).` : '';
    where.textContent = point ? `At ${Math.round(point.x)}, ${Math.round(point.y)} m.${facing}` : '';
    if (!responses) return speakerList.replaceChildren();
    const loudest = Math.max(...responses.speakers.map((speaker) => speaker.levelDb));
    speakerList.replaceChildren(...[...responses.speakers].sort((a, b) => a.offsetMs - b.offsetMs).map((speaker) => {
      const toggle = h('input', { type: 'checkbox', checked: !muted.has(speaker.deviceId), 'aria-label': `Play ${speaker.name}` });
      toggle.addEventListener('change', () => {
        if (toggle.checked) muted.delete(speaker.deviceId);
        else muted.add(speaker.deviceId);
        const chain = chains.find((entry) => entry.speaker.deviceId === speaker.deviceId);
        if (chain && audioContext) chain.out.gain.setTargetAtTime(toggle.checked ? 1 : 0, audioContext.currentTime, FADE_S / 3);
      });
      const frozen = speaker.freezes.reduce((total, [start, end]) => total + end - start, 0);
      return h('li', {},
        h('label', {}, toggle, ' ', h('span', { class: 'listen-name' }, speaker.name)),
        h('span', { class: 'muted' },
          `${speaker.route ? `${speaker.route} · ` : ''}+${speaker.offsetMs.toFixed(1)} ms · ${(speaker.levelDb - loudest).toFixed(0)} dB`
          + (frozen > 0 ? ` · frozen ${frozen.toFixed(1)} s/${Math.round(responses.playS)} s` : '')));
    }));
  }

  function place(x, y) {
    point = { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
    renderSpeakers();
    onChange();
    void updateResponses();
  }

  /** Moves the listener next to a device (2 m south of it, so it is not inside the box). */
  function placeNear(device) {
    place(device.x, device.y - 2);
  }

  toFloor.addEventListener('click', () => {
    const state = getState();
    if (state) place(state.scene.listeningPoint.x, state.scene.listeningPoint.y);
  });
  mode.addEventListener('change', () => void updateResponses());

  return {
    /** Moves the listener to a point of the venue, metres. */
    place,
    placeNear,
    /** Wires "At the selected device" to the dashboard's selection. */
    bindSelected(getSelected) {
      toSelected.addEventListener('click', () => {
        const device = getSelected();
        if (device) placeNear(device);
      });
    },
    /** Called after each /api/state: sets the default listener and follows new plans. */
    update() {
      const state = getState();
      if (!state) return;
      if (!point) place(state.scene.listeningPoint.x, state.scene.listeningPoint.y);
      else if (playing) void updateResponses();
    },
    /** Draws the listener on the map. */
    drawMarker(context, toCanvas, ratio) {
      if (!point) return;
      const [cx, cy] = toCanvas(point.x, point.y);
      context.strokeStyle = '#f0abfc';
      context.fillStyle = 'rgba(240, 171, 252, 0.25)';
      context.lineWidth = 2 * ratio;
      context.beginPath();
      context.arc(cx, cy, 9 * ratio, 0, 2 * Math.PI);
      context.fill();
      context.stroke();
      context.beginPath();
      context.arc(cx, cy, 15 * ratio, -Math.PI * 0.8, -Math.PI * 0.2);
      context.stroke();
      context.fillStyle = '#f0abfc';
      context.fillText(playing ? 'Listening' : 'Listener', cx + 13 * ratio, cy + 16 * ratio);
    },
  };
}

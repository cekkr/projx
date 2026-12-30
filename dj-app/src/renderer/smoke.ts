// Self-test run by `npm run smoke` (electron . --smoke-test): exercises the real renderer, the
// AudioWorklet + WebAssembly analyzer and the embedded LAN helper, then reports to the main process.

import { Dsp } from 'projx-dsp';
import { FaftGpu } from 'projx-dsp/gpu';
import type { DjApi, SmokeReport, PartyStatus } from '../shared/ipc.ts';
import { FFT_SIZE, type AnalysisFrame, type AudioEngine } from './audio/engine.ts';
import { createProgramBuffer, PROGRAM_FRAME_US, ProgramBufferWriter, type ProgramEncoderMessage } from './audio/program-buffer.ts';
import type { ProgramPacket } from './audio/program-encoder.ts';
import type { ProgramSender } from './audio/program-sender.ts';
import { DjSetDelay } from './audio/dj-set-delay.ts';
import { measureLag, OPUS_RATE, opusPreSkip, toneSum } from './audio/codec-delay.ts';
import { createNetworkGraph } from 'projx-mobile-ui/network-graph';
import { renderNetwork } from './ui/network-panel.ts';
import { idleStatus } from '../shared/ipc.ts';
import { PROGRAM_FORMATS, type ProgramLayout } from '../shared/program-layout.ts';
import { encodeProgramDatagram, parseProgramDatagram, type ProgramDatagram } from '../shared/program-datagram.ts';
import { renderPlayer } from 'projx-mobile-ui/www/js/views/player.js';
import { renderParty } from './ui/party-panel.ts';

const TEST_BIN = 43;
const TONE_AMPLITUDE = 0.5;
const EXPECTED_DB = 20 * Math.log10(TONE_AMPLITUDE); // −6.02 dBFS
const EXPECTED_RMS_DB = 20 * Math.log10(TONE_AMPLITUDE / Math.SQRT2); // −9.03 dBFS
const TOLERANCE_DB = 0.5;

function nthFrame(engine: AudioEngine, sourceId: string, n: number): Promise<AnalysisFrame> {
  return new Promise((resolve, reject) => {
    let seen = 0;
    const timer = setTimeout(() => reject(new Error('no analysis frames within 5 s')), 5_000);
    const unsubscribe = engine.onAnalysis((frame) => {
      if (frame.sourceId === sourceId && ++seen === n) {
        clearTimeout(timer);
        unsubscribe();
        resolve(frame);
      }
    });
  });
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  do {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (performance.now() < deadline);
  return false;
}

async function decodeProgramRms(packets: readonly ProgramPacket[], epoch: number): Promise<number> {
  const config = packets[0]?.decoderConfig;
  if (!config) throw new Error('No Opus decoder configuration was returned');
  return decodeRms(config, packets.map((packet) => {
    // Capture and acoustic latency are fixture values. The delayed hardware position is live.
    const frame = {
      epoch,
      sequence: BigInt(packet.sequence),
      captureReferenceNanos: packet.referenceNanos - 15_000_000n,
      presentationReferenceNanos: packet.outputReferenceNanos + 15_000_000n,
      payload: packet.payload,
    };
    const wire = encodeProgramDatagram(frame);
    const received = wire && parseProgramDatagram(wire);
    if (!received || received.epoch !== frame.epoch || received.sequence !== frame.sequence
      || received.captureReferenceNanos !== frame.captureReferenceNanos
      || received.presentationReferenceNanos !== frame.presentationReferenceNanos) {
      throw new Error('The Opus datagram did not preserve its timing fields');
    }
    return received;
  }));
}

async function decodeRms(config: AudioDecoderConfig, frames: readonly Pick<ProgramDatagram, 'sequence' | 'payload'>[]): Promise<number> {
  let decoded = 0;
  let sumSquares = 0;
  let samples = 0;
  const decoder = new AudioDecoder({
    error: (error) => { throw error; },
    output: (audio) => {
      // Measure after the first few packets, when the encoder and decoder have passed startup.
      if (decoded++ >= 3) {
        const pcm = new Float32Array(audio.numberOfFrames);
        for (let planeIndex = 0; planeIndex < audio.numberOfChannels; planeIndex++) {
          audio.copyTo(pcm, { planeIndex, format: 'f32-planar' });
          for (const value of pcm) sumSquares += value * value;
          samples += pcm.length;
        }
      }
      audio.close();
    },
  });
  try {
    decoder.configure(config);
    for (const received of frames) {
      decoder.decode(new EncodedAudioChunk({
        type: 'key', timestamp: Number(received.sequence) * PROGRAM_FRAME_US,
        duration: PROGRAM_FRAME_US, data: received.payload,
      }));
    }
    await decoder.flush();
    return 10 * Math.log10(sumSquares / samples);
  } finally {
    if (decoder.state !== 'closed') decoder.close();
  }
}

async function checkRenderedPaDelay(): Promise<number> {
  const rate = 48_000;
  const context = new OfflineAudioContext(1, 15 * rate, rate);
  const timing = new DjSetDelay(0);
  const delay = new DelayNode(context, { maxDelayTime: 0.05, delayTime: 0 });
  timing.rampTo(delay.delayTime, 0.004, 0.1);
  timing.rampTo(delay.delayTime, 0.001, 1);
  const source = context.createBufferSource();
  source.buffer = context.createBuffer(1, context.length, rate);
  const inputTimes = [0.05, 2, 4, 6, 8, 10, 12, 14];
  for (const inputS of inputTimes) source.buffer.getChannelData(0)[Math.round(inputS * rate)] = 1;
  source.connect(delay).connect(context.destination);
  source.start();
  const samples = (await context.startRendering()).getChannelData(0);
  let worstError = 0;
  for (const inputS of inputTimes) {
    let peak = Math.round(inputS * rate);
    for (let i = peak + 1; i <= (inputS + 0.01) * rate; i++) {
      if (samples[i]! > samples[peak]!) peak = i;
    }
    if (samples[peak]! < 0.45) throw new Error('The rendered PA impulse is missing');
    const expected = (inputS + Number(timing.stampDelayNanos(inputS)) / 1e9) * rate;
    worstError = Math.max(worstError, Math.abs(peak - expected));
  }
  return worstError;
}

async function announceProgramStream(api: DjApi, hostPeerId: string, packet: Pick<ProgramPacket, 'sequence' | 'decoderConfig'>): Promise<number> {
  if (!packet.decoderConfig || packet.decoderConfig.sampleRate !== 48_000) throw new Error('No 48 kHz Opus decoder configuration');
  const opusHead = Array.from(packet.decoderConfig.description, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const epoch = await api.program.announceStream(hostPeerId, String(packet.sequence), opusHead);
  if (epoch === null) throw new Error('The embedded helper did not advertise program announcements');
  return epoch;
}

interface CodecCheck {
  announced: number;
  /** Another channel's tones correlate near 0. Dense independent tones cost a 64 kbit/s pair some of its own. */
  leastCorrelation: number;
  /** Lags over every channel, each against its own signal, without and with the announced header. */
  bareLags: number[];
  alignedLags: number[];
  largestPayload: number;
}

/** The Opus packets of one slot's payload (PROTOCOL §11.1). */
function splitPayload(payload: Uint8Array<ArrayBuffer>, layout: ProgramLayout): Uint8Array<ArrayBuffer>[] {
  const packets: Uint8Array<ArrayBuffer>[] = [];
  let at = 0;
  for (let i = 1; i < PROGRAM_FORMATS[layout].bitrates.length; i++) {
    const length = (payload[at]! << 8) | payload[at + 1]!;
    packets.push(payload.slice(at + 2, at + 2 + length));
    at += 2 + length;
  }
  return [...packets, payload.slice(at)];
}

/**
 * The encoder worker at `sampleRate` announces its whole delay (PROTOCOL §10.2) and keeps every channel in
 * its place (§11.1): signals other than its own test tone, one per channel, decoded without the header, lag by
 * the announced pre-skip, and with the header come out aligned.
 */
async function verifyCodec(sampleRate: number, layout: ProgramLayout): Promise<CodecCheck> {
  const { channels, channelsPerStream, bitrates } = PROGRAM_FORMATS[layout];
  const buffer = createProgramBuffer(sampleRate, channels);
  const writer = new ProgramBufferWriter(buffer);
  const size = buffer.framesPerPacket;
  const packetsInFlight = new Int32Array(buffer.packetsInFlight);
  const frames = 40;
  const signal = (channel: number, rate: number, length: number) => toneSum(rate, length, 0, 230 + 17 * channel, 1.15, 0.414_213_562 + 0.05 * channel);
  const input = Array.from({ length: channels }, (_, channel) => signal(channel, sampleRate, frames * size));
  const worker = new Worker(new URL('./program-encoder-worker.js', import.meta.url), { type: 'module' });
  type Packet = Extract<ProgramEncoderMessage, { type: 'packet' }>;
  const packets: Packet[] = [];
  let error: string | undefined;
  worker.onmessage = ({ data }: MessageEvent<ProgramEncoderMessage>) => {
    if (data.type === 'error') error = data.message;
    else {
      packets.push(data);
      Atomics.sub(packetsInFlight, 0, 1);
    }
  };
  worker.onerror = (event) => { error = event.message; };
  try {
    worker.postMessage({ buffer, sampleRate, layout });
    for (let k = 0; k < frames; k += 4) {
      // Four frames at a time, after the encoder has caught up, so the bounded buffer never drops one.
      if (!await waitFor(() => packets.length >= k - 3 || error !== undefined) || error) throw new Error(error ?? `The Opus encoder stalled at frame ${k}`);
      for (let i = k; i < k + 4; i++) writer.write(input.map((plane) => plane.subarray(i * size, (i + 1) * size)), (i + 1) * size, size);
    }
    if (!await waitFor(() => packets.length >= frames - 4 || error !== undefined) || error) throw new Error(error ?? 'Too few Opus packets');
    if (packets.some((packet, i) => packet.sequence !== i + 1)) throw new Error('The Opus stream skipped a frame');
    const config = packets[0]?.decoderConfig;
    if (!config || config.sampleRate !== OPUS_RATE || config.layout !== layout || config.numberOfChannels !== channelsPerStream) {
      throw new Error(`No 48 kHz Opus decoder configuration for ${layout}`);
    }
    const decode = async (stream: number, description?: Uint8Array<ArrayBuffer>) => {
      const planes: Float32Array[][] = Array.from({ length: channelsPerStream }, () => []);
      const decoder = new AudioDecoder({
        error: (failure) => { error = failure.message; },
        output: (audio) => {
          planes.forEach((plane, planeIndex) => {
            const pcm = new Float32Array(audio.numberOfFrames);
            audio.copyTo(pcm, { planeIndex, format: 'f32-planar' });
            plane.push(pcm);
          });
          audio.close();
        },
      });
      decoder.configure({ codec: 'opus', sampleRate: OPUS_RATE, numberOfChannels: channelsPerStream, ...(description ? { description } : {}) });
      for (const packet of packets) {
        decoder.decode(new EncodedAudioChunk({
          type: 'key', timestamp: (packet.sequence - 1) * PROGRAM_FRAME_US, duration: PROGRAM_FRAME_US, data: splitPayload(packet.payload, layout)[stream]!,
        }));
      }
      await decoder.flush();
      decoder.close();
      return planes.map((plane) => {
        const joined = new Float32Array(plane.reduce((n, pcm) => n + pcm.length, 0));
        plane.reduce((offset, pcm) => { joined.set(pcm, offset); return offset + pcm.length; }, 0);
        return joined;
      });
    };
    const result: CodecCheck = {
      announced: opusPreSkip(config.description), bareLags: [], alignedLags: [], leastCorrelation: 1,
      largestPayload: Math.max(...packets.map(({ payload }) => payload.byteLength)),
    };
    for (let stream = 0; stream < bitrates.length; stream++) {
      const bare = await decode(stream);
      // With the header the decoder discards the announced pre-skip, so the program lines up with its input.
      const aligned = await decode(stream, config.description);
      for (let plane = 0; plane < channelsPerStream; plane++) {
        const reference = signal(stream * channelsPerStream + plane, OPUS_RATE, frames * 480);
        const withoutHeader = measureLag(bare[plane]!, reference);
        // 100 samples of padding keep a lag near zero inside the search, so an early output would show.
        const padded = new Float32Array(aligned[plane]!.length + 100);
        padded.set(aligned[plane]!, 100);
        result.bareLags.push(withoutHeader.lagSamples);
        result.alignedLags.push(measureLag(padded, reference).lagSamples - 100);
        result.leastCorrelation = Math.min(result.leastCorrelation, withoutHeader.correlation);
      }
    }
    if (error) throw new Error(error);
    return result;
  } finally {
    worker.terminate();
  }
}

async function verifyProgramGap(api: DjApi, hostPeerId: string): Promise<boolean> {
  const sampleRate = 44_100;
  const buffer = createProgramBuffer(sampleRate, 2);
  const writer = new ProgramBufferWriter(buffer);
  const packetsInFlight = new Int32Array(buffer.packetsInFlight);
  const worker = new Worker(new URL('./program-encoder-worker.js', import.meta.url), { type: 'module' });
  type Packet = Extract<ProgramEncoderMessage, { type: 'packet' }>;
  const packets: Packet[] = [];
  let error: string | undefined;
  worker.onmessage = ({ data }: MessageEvent<ProgramEncoderMessage>) => {
    if (data.type === 'error') error = data.message;
    else {
      packets.push(data);
      Atomics.sub(packetsInFlight, 0, 1);
    }
  };
  worker.onerror = (event) => { error = event.message; };
  const feed = (sequence: number) => {
    const pcm = new Float32Array(buffer.framesPerPacket);
    for (let i = 0; i < 4; i++) writer.write([pcm, pcm], (sequence + i) * pcm.length, pcm.length);
  };
  try {
    worker.postMessage({ buffer, sampleRate, layout: 'stereo' });
    feed(5);
    if (!await waitFor(() => packets.length >= 2 || error !== undefined) || error) {
      throw new Error(error ?? 'No packets from the first Opus stream');
    }
    feed(20);
    if (!await waitFor(() => packets.some((packet) => packet.sequence > 20) || error !== undefined) || error) {
      throw new Error(error ?? 'No packets from the restarted Opus stream');
    }
    const restarted = packets.find((packet) => packet.sequence === 20);
    if (packets[0]?.sequence !== 5 || !restarted) return false;
    const firstEpoch = await announceProgramStream(api, hostPeerId, packets[0]);
    const resetEpoch = await announceProgramStream(api, hostPeerId, restarted);
    return firstEpoch === 1 && resetEpoch === 2
      && packets.every((packet) => packet.sequence < 9 || packet.sequence >= 20);
  } finally {
    worker.terminate();
  }
}

export async function runSmokeTest(api: DjApi, engine: AudioEngine, program: ProgramSender): Promise<SmokeReport> {
  const details: string[] = [];
  let ok = true;
  const check = (passed: boolean, message: string) => {
    ok &&= passed;
    details.push(`${passed ? 'ok  ' : 'FAIL'} ${message}`);
  };
  check(document.title === 'projX DJ Set', 'window document title is projX DJ Set');

  try {
    let selected = '';
    const graph = createNetworkGraph((id) => { selected = id; });
    const model = { centerId: 'self', label: 'Test network', nodes: [
      { id: 'self', label: 'You' }, { id: 'peer', label: '<img src=x onerror=alert(1)>', selectable: true },
    ], links: [{ source: 'self', target: 'peer' }] };
    document.body.append(graph.element);
    graph.update(model);
    const peer = graph.element.querySelector<SVGGElement>('[data-node-id="peer"]')!;
    check(graph.element.querySelectorAll('.graph-edge').length === 1 && !graph.element.querySelector('img'), 'graph draws graph-js edges and treats peer labels as text');
    check(peer.querySelectorAll('.graph-label tspan').length === 2, 'long graph labels use two safe text lines');
    peer.focus();
    peer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    check(selected === 'peer', 'graph supports keyboard selection');
    graph.update(model);
    check(document.activeElement === peer, 'unchanged graph updates preserve focused controls');
    graph.update(model, 'peer');
    check(document.activeElement?.getAttribute('data-node-id') === 'peer', 'selection redraw restores keyboard focus');
    graph.update({ centerId: 'self', label: 'Empty', nodes: [], links: [] });
    check(graph.element.querySelectorAll('.graph-node, .graph-edge').length === 0, 'graph removes stale nodes and edges');
    graph.element.remove();

    const panel = renderNetwork();
    const fixture = { ...idleStatus(), state: 'live' as const, peers: [
      { peerId: 'p1', role: 'speaker' as const, name: 'Phone' },
    ] };
    panel.update(fixture);
    check(!panel.element.hidden && panel.element.querySelectorAll('.graph-node').length === 2, 'network panel renders live membership');
    panel.update({ ...fixture, peers: Array.from({ length: 200 }, (_, i) => ({ peerId: `p${i}`, role: 'speaker' as const, name: `Phone ${i}` })) });
    check(panel.element.querySelectorAll('.graph-node').length === 201 && panel.element.querySelectorAll('.graph-edge').length === 200,
      'complete DJ map renders all 200 speakers without truncation');
    panel.update({ ...fixture, peers: [] });
    check(panel.element.querySelectorAll('.graph-edge').length === 0, 'network panel removes a departed speaker');
    panel.update(idleStatus());
    check(panel.element.hidden === true, 'network panel hides on stop');
  } catch (error) {
    check(false, `network UI: ${String(error)}`);
  }

  try {
    let current: PartyStatus = { ...idleStatus(), state: 'live' as const, peers: Array.from({ length: 130 }, (_, i) => ({
      peerId: `p${i}`, role: 'speaker' as const, name: `Phone ${i}`,
    })) };
    let push!: (status: typeof current) => void;
    const view = renderParty({ ...api, party: {
      status: async () => current, start: async () => current, stop: async () => idleStatus(),
      onStatus: (listener) => { push = listener; return () => {}; },
    } }, engine);
    await Promise.resolve();
    push({ ...current, mode: { kind: 'lan', port: 8787 } });
    check(view.network.textContent!.includes('This computer provides the party clock'), 'LAN clock is shown in Network');
    push({ ...current, mode: { kind: 'remote', url: 'wss://helper.example/ws' }, helperRoundTripNanos: 12_400_000 });
    check(view.network.textContent!.includes('Helper round trip 12.4 ms'), 'remote helper round trip is shown in Network');
    push(current);
    check(!view.network.textContent!.includes('Helper round trip'), 'an unavailable clock measurement is cleared');
    const musicStat = view.bar.querySelector<HTMLElement>('.music-stat')!;
    view.showMusicInputs(0);
    const silentWarned = musicStat.textContent === 'None' && musicStat.dataset.warn === 'true';
    view.showMusicInputs(2);
    check(silentWarned && musicStat.textContent === '2 on' && musicStat.dataset.warn === 'false',
      'the status bar warns when a live party has no music input');
    check(view.speakers.querySelector('.speaker-overview')!.textContent!.includes('130Getting ready')
      && view.speakers.querySelectorAll('.speaker-list li').length === 0,
    'festival overview counts all 130 speakers and leaves their individual list collapsed');
    const details = view.speakers.querySelector<HTMLDetailsElement>('.speaker-details')!;
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
    check(view.speakers.querySelectorAll('.speaker-list li').length === 130, 'expanding the speaker list keeps every member');
    current = { ...current, alignment: { planner: 'helper', planVersion: 1, coherent: true, maxArrivalSpreadNanos: 0,
      speakers: [{ peerId: 'p1', state: 'relay', delayNanos: 600_000_000, planVersion: 1, ackedVersion: 1,
        reason: null, bandGainDb: [0, -3, 0, null, 0, 0], equalized: true }] } };
    push(current);
    check(view.speakers.querySelector('.speaker-overview')!.textContent!.includes('1Ready · equalized') &&
      view.speakers.querySelector('.speaker-list')!.textContent!.includes('relay · equalized'), 'equalization appears in ready counts and speaker chips');
    check(view.speakers.querySelector('.speaker-headline')!.textContent === '1 of 130 speakers ready to play',
      'the speaker headline counts ready speakers out of everyone who joined');
    const picker = view.connections.querySelector<HTMLSelectElement>('[aria-label="Inspect network member"]')!;
    picker.value = 'peer:p1';
    picker.dispatchEvent(new Event('change'));
    check(view.connections.querySelector('.network-detail')!.textContent!.includes('120–300 Hz: -3.0 dB') &&
      view.connections.querySelector('.network-detail')!.textContent!.includes('800 Hz–2 kHz: muted'), 'inspector shows the last planned gains and muted bands');
    current.alignment!.speakers[0]!.channelGain = [0.75, 0.25];
    push(current);
    check(view.connections.querySelector('.network-detail')!.textContent!.includes('Left: 75%\nRight: 25%'), 'inspector shows which channels a speaker leans to');
    push({ ...current, mode: { kind: 'remote', url: 'wss://helper.example/ws', programLayout: 'surround' }, programLayout: 'mono' });
    const monoNoted = view.network.textContent!.includes('too old to share out channels');
    push({ ...current, mode: { kind: 'lan', port: 8787, programLayout: 'surround' }, programLayout: 'surround' });
    check(monoNoted && !view.network.textContent!.includes('too old to share out channels') && view.networkSummary.textContent!.includes('Surround 5.1'),
      'Setup names the party\'s channels and says when the helper only supports mono');
    current.alignment!.speakers[0]!.ackedVersion = 0;
    push(current);
    check(!view.speakers.querySelector('.speaker-overview')!.textContent!.includes('Ready · equalized') &&
      view.connections.querySelector('.network-detail')!.textContent!.includes('plan awaiting acknowledgement'), 'pending relay equalization is not shown as ready');


    current = { ...current, peers: current.peers.slice(1) };
    push(current);
    check(details.open && view.speakers.querySelectorAll('.speaker-list li').length === 129,
      'live membership updates preserve the expanded list and remove departed speakers');
    view.bar.querySelector<HTMLButtonElement>('.main-action')!.click();
    push(current);
    check(view.bar.querySelector('.main-action')!.textContent === 'Click again to stop',
      'overview updates preserve the two-click stop confirmation');
    view.bar.querySelector<HTMLButtonElement>('.main-action')!.click();
    await Promise.resolve();
    check(details.hidden && !details.open && view.speakers.querySelectorAll('.speaker-list li').length === 0,
      'stopping clears the speaker overview and individual list');
  } catch (error) {
    check(false, `speaker overview UI: ${String(error)}`);
  }

  try {
    let current = idleStatus();
    let devices = [{ deviceId: 'interface', label: 'PA interface' }] as MediaDeviceInfo[];
    let attempts = 0;
    let prepared = '';
    let disabled = false;
    const view = renderParty({ ...api, party: {
      status: async () => current,
      start: async (mode) => {
        attempts += 1;
        current = { ...current, mode, state: 'live', djSet: { lookaheadMs: 300, delayMs: null } };
        return current;
      },
      stop: async () => (current = idleStatus()),
      onStatus: () => () => {},
    } }, {
      listDjSetOutputs: async () => devices,
      prepareDjSetOutput: async (id) => {
        prepared = id;
        if (!attempts && prepared === 'interface') throw new Error('Output could not be opened');
      },
      disableDjSetOutput: () => { disabled = true; },
    });
    await Promise.resolve();
    const lookahead = view.network.querySelector<HTMLSelectElement>('[aria-label="DJ set look-ahead"]')!;
    const output = view.network.querySelector<HTMLSelectElement>('#dj-set-output')!;
    const button = view.bar.querySelector<HTMLButtonElement>('.main-action')!;
    const remote = view.network.querySelector<HTMLInputElement>('input[value="remote"]')!;
    remote.checked = true;
    button.click();
    check(view.bar.textContent!.includes("Enter the online helper's address") && attempts === 0,
      'an online helper without an address is caught before starting');
    view.network.querySelector<HTMLInputElement>('input[value="lan"]')!.checked = true;
    lookahead.value = '300';
    lookahead.dispatchEvent(new Event('input'));
    await view.refreshOutputs();
    check(!output.parentElement!.hidden && output.options[1]?.text === 'PA interface', 'Network lists available PA outputs when projX drives the DJ set');
    output.value = 'interface';
    button.click();
    check(await waitFor(() => view.bar.textContent!.includes('Output could not be opened')) && prepared === 'interface' && attempts === 0,
      'a rejected PA route is shown before creating the party');
    output.value = '';
    button.click();
    check(await waitFor(() => output.disabled && current.state === 'live') && prepared === '', 'system-default recovery starts the party and locks the output');
    button.click();
    button.click();
    if (!await waitFor(() => !output.disabled)) throw new Error('PA output did not unlock after stop');
    output.value = 'interface';
    button.click();
    if (!await waitFor(() => output.disabled && current.state === 'live')) throw new Error('PA test party did not start');
    view.showOutputClock({ contextNanos: 1_000n, referenceNanos: 20_000n, ipcUncertaintyNanos: 3_000n, outputLatencyS: 0.01 });
    devices = [];
    await view.refreshOutputs();
    check(disabled && output.value === 'interface' && view.bar.textContent!.includes('The DJ set output was disconnected')
      && !view.network.textContent!.includes('DJ audio clock linked'), 'losing a selected PA output disconnects the mix and clears its timing');
  } catch (error) {
    check(false, `PA output controls: ${String(error)}`);
  }

  // The same mobile view ships in both WebViews; exercise it with native-shaped replies.
  const mobileRoot = document.createElement('div');
  document.body.append(mobileRoot);
  let cleanupMobile: (() => void) | undefined;
  try {
    const set = { sessionCode: 'K7M2QX', name: 'Test party', speakerCount: 2, reachable: true };
    const cached = { location: 'ready', sets: [set], joined: { ...set, sync: 'in_sync' } };
    cleanupMobile = renderPlayer(mobileRoot, { player: { autoJoin: false, declined: new Set() }, party: {
      preview: false, snapshot: cached, nearby: () => new Promise(() => {}), join: async () => {}, leave: async () => {},
    } });
    check(mobileRoot.textContent!.includes('In sync') && !mobileRoot.textContent!.includes('Looking for parties')
      && mobileRoot.querySelector<HTMLButtonElement>('.connect-party')!.hidden
      && !mobileRoot.querySelector<HTMLButtonElement>('button.secondary.connect-party')!.hidden,
    'returning from Settings draws the cached joined state before a delayed poll answers');
    cleanupMobile();
    mobileRoot.replaceChildren();

    let rejectPoll!: (error: Error) => void;
    let listens = 0;
    let stops = 0;
    cleanupMobile = renderPlayer(mobileRoot, { player: { autoJoin: false, declined: new Set() }, party: {
      preview: false, snapshot: { ...cached, joined: { ...cached.joined, details: { simulatorAudio: true } } },
      nearby: () => new Promise((_resolve, reject) => { rejectPoll = reject; }), join: async () => {}, leave: async () => {},
      listen: async () => { listens++; }, stopListening: async () => { stops++; },
    } });
    const soundCheck = mobileRoot.querySelector<HTMLElement>('.sound-check')!;
    soundCheck.querySelector('button')!.click();
    check(await waitFor(() => soundCheck.textContent!.includes('Playing the simulated set')) && listens === 1,
      'the simulator Sound check starts an audition through the native bridge');
    rejectPoll(new Error('Simulator disconnected'));
    check(await waitFor(() => soundCheck.hidden === true) && stops === 1 && mobileRoot.textContent!.includes('Checking party connection')
      && !mobileRoot.textContent!.includes('In sync'), 'a failed poll stops venue audio and removes stale playing status');
    cleanupMobile();
    mobileRoot.replaceChildren();

    cleanupMobile = renderPlayer(mobileRoot, { player: { autoJoin: false, declined: new Set() }, party: {
      preview: false, snapshot: { location: 'ready', sets: [], joined: null },
      nearby: () => new Promise(() => {}), join: async () => {}, leave: async () => {},
    } });
    const codeForm = mobileRoot.querySelector<HTMLFormElement>('.code-form')!;
    let scrolled = 0;
    codeForm.scrollIntoView = () => { scrolled++; };
    const codeSection = mobileRoot.querySelector<HTMLDetailsElement>('.code')!;
    const codeInput = codeForm.querySelector('input')!;
    mobileRoot.querySelector<HTMLButtonElement>('.connect-party')!.click();
    check(codeSection.open && document.activeElement === codeInput && scrolled === 1,
      'the code fallback opens, focuses and scrolls its input into view');
    codeInput.blur();
    codeSection.dispatchEvent(new Event('toggle'));
    check(document.activeElement === codeInput && scrolled === 2, 'opening the code disclosure also reveals its input');
    cleanupMobile();
    mobileRoot.replaceChildren();

    let joins = 0;
    let releaseJoin!: () => void;
    const gate = new Promise<void>((resolve) => { releaseJoin = resolve; });
    cleanupMobile = renderPlayer(mobileRoot, { player: { autoJoin: false, declined: new Set() }, party: {
      preview: false,
      nearby: async () => ({ location: 'ready', sets: [set], joined: null }),
      join: async () => { joins++; await gate; }, leave: async () => {},
    } });
    await Promise.resolve();
    const connect = mobileRoot.querySelector<HTMLButtonElement>('.connect-party')!;
    check(mobileRoot.querySelectorAll('.graph-node').length === 4 && !connect.disabled, 'mobile map uses the native snapshot');
    connect.click();
    connect.click();
    check(joins === 1 && connect.disabled, 'mobile connect prevents duplicate joins');
    cleanupMobile();
    releaseJoin();
    mobileRoot.replaceChildren();
    cleanupMobile = renderPlayer(mobileRoot, { player: { autoJoin: false, declined: new Set() }, party: {
      preview: false,
      nearby: async () => ({ location: 'ready', sets: [], joined: { ...set, sync: 'in_sync', peerMap: {
        nearby: [{ peerId: 'near-person', name: 'Near person', sync: 'in_sync' },
          { peerId: 'private-far', name: 'Hidden far person', proximity: 'farther' }], fartherCount: 10, unlocatedCount: 0,
      } } }), join: async () => {}, leave: async () => {},
    } });
    await Promise.resolve();
    check(mobileRoot.textContent!.includes('Near person') && !mobileRoot.textContent!.includes('Hidden far person'),
      'joined mobile map shows nearby detail and hides farther identities');
    const leave = mobileRoot.querySelector<HTMLButtonElement>('button.secondary.connect-party')!;
    leave.click();
    check(leave.textContent === 'Tap again to leave' && mobileRoot.textContent!.includes('Near person'), 'leaving takes a second tap');
    leave.click();
    check(!mobileRoot.textContent!.includes('Near person'), 'leaving removes nearby peer details immediately');
    cleanupMobile();
    mobileRoot.replaceChildren();
    cleanupMobile = renderPlayer(mobileRoot, { player: { autoJoin: true, declined: new Set() }, party: {
      preview: false,
      nearby: async () => { throw Object.assign(new Error('Not implemented'), { code: 'unknown_method' }); },
      join: async () => {}, leave: async () => {},
    } });
    await Promise.resolve();
    check(mobileRoot.textContent!.includes('Coming soon') && !mobileRoot.textContent!.includes('null')
      && !mobileRoot.querySelector('.preview-note') && mobileRoot.querySelectorAll('.graph-node').length === 1,
    'native discovery unavailable shows an honest empty map without preview data');
  } catch (error) {
    check(false, `mobile map UI: ${String(error)}`);
  } finally {
    cleanupMobile?.();
    mobileRoot.remove();
  }

  try {
    const context = await engine.ensureStarted();
    const frequency = (TEST_BIN * context.sampleRate) / FFT_SIZE;
    const tone = await engine.addTestTone(frequency, TONE_AMPLITUDE);
    // Skip the first frames: the ring buffer must be full of tone for a clean spectrum.
    const frame = await nthFrame(engine, tone.id, 6);
    const peakBin = frame.spectrumDb.indexOf(Math.max(...frame.spectrumDb));
    check(peakBin === TEST_BIN, `spectrum peak at bin ${peakBin} (expected ${TEST_BIN}, ${frequency.toFixed(2)} Hz @ ${context.sampleRate} Hz)`);
    check(Math.abs((frame.spectrumDb[TEST_BIN] ?? -120) - EXPECTED_DB) < TOLERANCE_DB, `spectrum level ${frame.spectrumDb[TEST_BIN]?.toFixed(2)} dBFS (expected ${EXPECTED_DB.toFixed(2)})`);
    check(Math.abs((frame.peakDb[0] ?? -120) - EXPECTED_DB) < TOLERANCE_DB, `peak meter ${frame.peakDb[0]?.toFixed(2)} dBFS`);
    check(Math.abs((frame.rmsDb[0] ?? -120) - EXPECTED_RMS_DB) < TOLERANCE_DB, `RMS meter ${frame.rmsDb[0]?.toFixed(2)} dBFS (expected ${EXPECTED_RMS_DB.toFixed(2)})`);
    // The DJ set through this computer (docs/PROTOCOL.md §10.7): every source into a delay line to the
    // output, starting at 0 and moved only along the §9.6 ramp (0 → 145 ms takes minutes at r_max).
    await engine.setDjSet(0.3);
    const startedAt = context.currentTime;
    const rampEnd = engine.rampDjSet(0.145) ?? 0;
    const expectedS = 15 * 0.145 / (8 * 0.001);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const now = engine.djSetDelayS ?? -1;
    check(Math.abs(rampEnd - startedAt - expectedS) < 0.1 && now >= 0 && now < 0.001,
      `DJ set through this computer: ramp to 145 ms over ${(rampEnd - startedAt).toFixed(1)} s (§9.6 limit ${expectedS.toFixed(1)} s), ${(now * 1000).toFixed(4)} ms after 0.2 s`);
    const renderedError = await checkRenderedPaDelay();
    check(renderedError <= 1, `PA timestamp agrees with Chromium's rendered delay to ${renderedError.toFixed(3)} samples`);
    await engine.setDjSet(null);
    const enabling = engine.setDjSet(0.3);
    await engine.setDjSet(null);
    await enabling;
    check(engine.djSetDelayS === null, 'stopping during output startup keeps the DJ set silent');
    engine.removeSource(tone.id);
    const unavailable = await engine.prepareDjSetOutput('missing-projx-smoke-device').then(() => false, () => true);
    check(unavailable, 'Chromium rejects a missing PA output device');
    engine.disableDjSetOutput();
    await engine.setDjSet(0.3);
    check(engine.djSetDelayS === null, 'a disabled PA mix stays disconnected across new plans');
  } catch (error) {
    check(false, `audio analysis: ${String(error)}`);
  }

  try {
    const port = document.querySelector<HTMLInputElement>('[aria-label="LAN port"]')!;
    const lookahead = document.querySelector<HTMLSelectElement>('[aria-label="DJ set look-ahead"]')!;
    const button = document.querySelector<HTMLButtonElement>('.main-action')!;
    port.value = '0';
    lookahead.value = '300';
    lookahead.dispatchEvent(new Event('input'));
    button.click();
    await waitFor(async () => (await api.party.status()).state === 'live');
    const status = await api.party.status();
    check(status.state === 'live' && /^[A-HJ-NP-Z2-9]{6}$/.test(status.sessionCode ?? ''), `LAN party ${status.state}, session ${status.sessionCode}, ${status.error ?? 'no error'}`);
    check(status.alignment?.planner === 'helper', `alignment planned by ${status.alignment?.planner ?? 'nobody'} (expected the embedded helper)`);
    check(await waitFor(() => document.body.textContent!.includes('DJ audio clock linked')), 'Network displays a live hardware clock mapping through IPC');
    const clock = await engine.measureDjSetClock(api.clock.probe);
    const { hostReceive } = await api.clock.probe();
    check(clock !== null && clock.referenceNanos > hostReceive - 1_000_000_000n && clock.referenceNanos < hostReceive + 1_000_000_000n,
      `hardware output timestamp is on the LAN clock${clock ? `, IPC half-RTT ${(Number(clock.ipcUncertaintyNanos) / 1e6).toFixed(2)} ms` : ''}`);
    const hostPeerId = (await api.party.status()).peers.find((peer) => peer.role === 'host')?.peerId;
    if (!hostPeerId) throw new Error('The live party has no host peer');
    for (const [rate, layout] of [[48_000, 'mono'], [44_100, 'mono'], [48_000, 'stereo'], [44_100, 'stereo'], [48_000, 'surround'], [44_100, 'surround']] as const) {
      const codec = await verifyCodec(rate, layout);
      const list = (lags: number[]) => lags.map((lag) => lag.toFixed(2)).join(' ');
      check(codec.bareLags.every((lag) => Math.abs(lag - codec.announced) <= 0.6) && codec.announced >= 312
        && codec.alignedLags.every((lag) => Math.abs(lag) <= 0.6) && codec.leastCorrelation > 0.8 && codec.largestPayload <= 992,
      `${layout} Opus at ${rate / 1000} kHz keeps its channels and announces its measured delay: pre-skip ${codec.announced}, decoded lags ${list(codec.bareLags)} without the header, ${list(codec.alignedLags)} with it, correlation ≥ ${codec.leastCorrelation.toFixed(3)}, slots ≤ ${codec.largestPayload} bytes`);
    }
    check(await verifyProgramGap(api, hostPeerId),
      '44.1 kHz input encodes to 48 kHz and announces a new epoch at the original sequence after a gap');
    const { hostReceive: beforeEncoding } = await api.clock.probe();
    const programTone = await engine.addTestTone(1_000, 0.05);
    try {
      const packets: ProgramPacket[] = [];
      let encoderError: Error | undefined;
      let encoderClockProbes = 0;
      const probe = () => {
        encoderClockProbes += 1;
        return api.clock.probe();
      };
      const stopEncoding = await engine.startProgramEncoding(probe, (packet) => packets.push(packet), (error) => { encoderError = error; });
      engine.rampDjSet(0.004);
      if (!await waitFor(() => packets.length >= 16 || encoderError !== undefined) || encoderError) {
        throw encoderError ?? new Error('No Opus packets from the PA mix');
      }
      const batch = packets.slice(0, 16);
      const epoch = await announceProgramStream(api, hostPeerId, batch[0]!);
      check(epoch === 3, 'Starting the PA encoder announces its own epoch on the control connection');
      const decodedRms = await decodeProgramRms(batch, epoch);
      const expectedRms = 20 * Math.log10(0.05 / Math.SQRT2);
      const spaced = batch.every((packet, index) => index === 0 || (
        packet.sequence === batch[index - 1]!.sequence + 1
        && packet.referenceNanos - batch[index - 1]!.referenceNanos === 10_000_000n
      ));
      check(spaced && Math.abs(decodedRms - expectedRms) < 1
        && batch[0]!.referenceNanos > beforeEncoding - 1_000_000_000n
        && batch[0]!.referenceNanos < beforeEncoding + 1_000_000_000n,
      `PA mix encoded and decoded on the LAN clock at 10 ms per Opus packet (${decodedRms.toFixed(2)} dBFS RMS)`);
      const refreshed = await waitFor(() => packets.length >= 900 || encoderError !== undefined, 12_000);
      if (encoderError) throw encoderError;
      const continuous = packets.every((packet, index) => {
        if (index === 0) return true;
        const previous = packets[index - 1]!;
        const sequenceStep = BigInt(packet.sequence - previous.sequence);
        const stampStep = packet.referenceNanos - previous.referenceNanos;
        const outputStep = packet.outputReferenceNanos - previous.outputReferenceNanos;
        return sequenceStep > 0n && stampStep >= sequenceStep * 9_990_000n && stampStep <= sequenceStep * 10_010_000n
          && outputStep >= sequenceStep * 9_979_000n && outputStep <= sequenceStep * 10_021_000n;
      });
      const last = packets.at(-1)!;
      const realizedDelay = last.outputReferenceNanos - last.referenceNanos;
      check(refreshed && encoderClockProbes >= 25 && continuous,
        `PA clock stayed continuous past its initial anchor horizon (${packets.length} packets, ${encoderClockProbes} IPC probes)`);
      check(batch[0]!.decoderConfig?.layout === 'stereo' && (await api.party.status()).programLayout === 'stereo',
        'the PA mix is encoded in the party\'s stereo layout');
      check(batch[0]!.outputReferenceNanos - batch[0]!.referenceNanos < 10_000n
        && realizedDelay >= 3_996_000n && realizedDelay <= 4_004_000n,
      `live Opus packets tracked the PA's look-ahead ramp to ${(Number(realizedDelay) / 1e6).toFixed(3)} ms`);
      // The product's own path: encode, announce and send, with a speaker listening over UDP (PROTOCOL §10.8).
      stopEncoding();
      const { hostReceive: beforeSending } = await api.clock.probe();
      program.start(hostPeerId);
      const heard = await api.smoke.listen(100);
      const { hostReceive: afterSending } = await api.clock.probe();
      const live = heard.datagrams.map((bytes) => parseProgramDatagram(bytes));
      const paLatency = BigInt(heard.stream.paLatencyNanos ?? -1);
      const inOrder = live.every((frame, index) => frame !== undefined && frame.epoch === heard.stream.epoch
        && (index === 0 || frame.sequence === live[index - 1]!.sequence + 1n)
        && frame.captureReferenceNanos > beforeSending - 1_000_000_000n && frame.captureReferenceNanos < afterSending
        && frame.presentationReferenceNanos - frame.captureReferenceNanos >= paLatency);
      const description = Uint8Array.from(heard.stream.opusHead.match(/../g)!, (byte) => parseInt(byte, 16));
      const liveRms = await decodeRms({ ...batch[0]!.decoderConfig!, description }, live.map((frame) => frame!));
      check(heard.stream.epoch === epoch + 1 && paLatency >= 0n && inOrder && Math.abs(liveRms - expectedRms) < 1,
        `a speaker received ${live.length} consecutive live frames by UDP at ${liveRms.toFixed(2)} dBFS RMS, ${heard.overControl} before its path opened, PA latency ${(Number(paLatency) / 1e6).toFixed(1)} ms`);
      const stopped = await api.party.stop();
      check(stopped.state === 'idle', `party stopped (${stopped.state})`);
      check(await waitFor(() => !document.body.textContent!.includes('DJ audio clock linked') && engine.djSetDelayS === null),
        'stopping clears the hardware clock diagnostics and PA');
      const finalCount = packets.length;
      await new Promise((resolve) => setTimeout(resolve, 50));
      check(packets.length === finalCount && encoderError === undefined, 'stopping the PA ends its local program stream');
    } finally {
      engine.removeSource(programTone.id);
      await api.party.stop();
    }
  } catch (error) {
    check(false, `party: ${String(error)}`);
  }

  try {
    // FAFT's compute tiers (dsp/AGENTS.md): a dense Hann scan of a program-like window, in WebAssembly
    // (scalar and SIMD) and on WebGPU, which must agree with the f64 reference to 2e-4 of the strongest.
    const dsp = await Dsp.instantiate(await (await fetch('projx-dsp.wasm')).arrayBuffer());
    let seed = 1;
    const noise = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648 - 0.5);
    const samples = Float32Array.from({ length: 4096 }, (_, k) => 0.4 * Math.sin(0.0731 * k) + 0.25 * Math.sin(0.4127 * k + 1)
      + 0.1 * Math.sin(2.49 * k + 2) + 0.02 * noise());
    const duration = dsp.prepareFaft(samples);
    const density = 2;
    const step = (2 * Math.PI) / duration / density;
    const count = Math.floor(Math.PI / step);
    const time = (run: () => unknown) => {
      const started = performance.now();
      run();
      return performance.now() - started;
    };
    const scalarMs = time(() => dsp.faftScan(0, step, count, density, false));
    const simdMs = time(() => dsp.faftScan(0, step, count, density, true));
    const fastMs = time(() => dsp.faftScan(0, step, count, density, 'fast'));
    const reference = Float64Array.from(dsp.faftScan(0, step, count, density, true));
    // The equalizer's batch: one joint fit's values (48 tones, three rectangular values each) on a
    // 2048-sample window, where a GPU round trip, not its throughput, decides.
    const window = samples.subarray(0, 2049);
    dsp.prepareFaft(window);
    const batch = Array.from({ length: 144 }, (_, k) => 0.002 + k * 0.0053);
    let batchWasmMs = 0;
    for (let k = 0; k < 20; k++) batchWasmMs += time(() => dsp.faftValues(batch, { fast: true })) / 20;
    const windowAtoms = Float64Array.from(dsp.faftAtoms);
    dsp.prepareFaft(samples);
    const gpu = await FaftGpu.create();
    if (!gpu) {
      check(true, `FAFT scan ${count} × ${duration}: WebAssembly ${scalarMs.toFixed(0)} ms, SIMD ${simdMs.toFixed(0)} ms, f32 lanes ${fastMs.toFixed(0)} ms; WebGPU unavailable (no adapter)`);
    } else {
      await gpu.scan(dsp.faftAtoms, dsp.faftAtomStride, 0, step, count, density);
      const started = performance.now();
      const scan = await gpu.scan(dsp.faftAtoms, dsp.faftAtomStride, 0, step, count, density);
      const gpuMs = performance.now() - started;
      const strongest = Math.max(...reference);
      const deviation = Math.max(...reference.map((value, k) => Math.abs(value - scan[k]!))) / strongest;
      check(deviation < 2e-4, `FAFT scan ${count} × ${duration}: WebAssembly ${scalarMs.toFixed(0)} ms, SIMD ${simdMs.toFixed(0)} ms, f32 lanes ${fastMs.toFixed(0)} ms, WebGPU ${gpuMs.toFixed(1)} ms; GPU off the f64 reference by ${deviation.toExponential(1)} of the strongest`);
      await gpu.rect(windowAtoms, dsp.faftAtomStride, batch);
      let batchGpuMs = 0;
      for (let k = 0; k < 20; k++) {
        const t0 = performance.now();
        await gpu.rect(windowAtoms, dsp.faftAtomStride, batch);
        batchGpuMs += (performance.now() - t0) / 20;
      }
      check(true, `FAFT equalizer batch (144 values × 2048 intervals): WebAssembly f32 lanes ${batchWasmMs.toFixed(2)} ms, WebGPU round trip ${batchGpuMs.toFixed(2)} ms`);
      // A GPU round trip's floor (one value on a one-interval window): what any per-frame GPU step adds.
      const tiny = Float64Array.from(windowAtoms.subarray(0, dsp.faftAtomStride));
      await gpu.rect(tiny, dsp.faftAtomStride, [0.1]);
      let floorMs = Infinity;
      for (let k = 0; k < 20; k++) {
        const t0 = performance.now();
        await gpu.rect(tiny, dsp.faftAtomStride, [0.1]);
        floorMs = Math.min(floorMs, performance.now() - t0);
      }
      // The component equalizer over 10 s of program-like sound (dsp/AGENTS.md): the stream, the batch
      // with WebAssembly values (the stream bit for bit), and the batch with every round's values on WebGPU.
      const rate = 44_100;
      // Chords of four notes changing every half second, ten partials each with vibrato, and a
      // percussive noise burst on every beat: as many tones per window as orchestral music.
      const chords = [[220, 277.2, 329.6, 440], [196, 246.9, 293.7, 392], [174.6, 220, 261.6, 349.2], [164.8, 207.7, 246.9, 329.6]];
      const program = Float32Array.from({ length: 10 * rate }, (_, k) => {
        const t = k / rate;
        const chord = chords[Math.floor(t * 2) % chords.length]!;
        const beat = t * 2 - Math.floor(t * 2);
        let v = 0.15 * noise() * Math.exp(-30 * beat);
        for (const [n, f] of chord.entries()) {
          for (let h = 1; h <= 10; h++) v += (0.08 / h) * Math.sin(2 * Math.PI * f * h * t * (1 + 0.003 * Math.sin(2 * Math.PI * 5 * t)) + n + h);
        }
        return v;
      });
      const options = { edges: [250, 2000].map((hz) => (2 * Math.PI * hz) / rate) };
      const gains = [1.5, 1, 0.5];
      const t0 = performance.now();
      const stream = dsp.equalize(program, options, gains);
      const streamMs = performance.now() - t0;
      const wasmBatch = await dsp.equalizeBatch(program, options, gains);
      const exact = wasmBatch.output.every((value, k) => value === stream.output[k]);
      const evaluator = gpu.batchEvaluator();
      await dsp.equalizeBatch(program.subarray(0, 2 * rate), options, gains, evaluator); // warm-up
      const gpuBatch = await dsp.equalizeBatch(program, options, gains, evaluator);
      evaluator.destroy();
      let peak = 0;
      let squares = 0;
      for (let k = 0; k < stream.output.length; k++) {
        peak = Math.max(peak, Math.abs(gpuBatch.output[k]! - stream.output[k]!));
        squares += stream.output[k]! ** 2;
      }
      const relative = peak / Math.sqrt(squares / stream.output.length);
      // f32 values differ from the f32 lanes' at 1e-6, enough to flip a few of the fit's threshold
      // decisions among close partials; the bands still add up to the input, so what moves is a tone's
      // energy between its band and the residual's: each band's level must agree.
      const levelDb = (band: Float32Array) => 10 * Math.log10(band.reduce((sum, v) => sum + v * v, 0) / band.length);
      const bandDb = Math.max(...stream.bands.map((band, b) => Math.abs(levelDb(band) - levelDb(gpuBatch.bands[b]!))));
      const perSecond = (ms: number) => (ms / 10).toFixed(1);
      check(exact && relative < 1e-2 && bandDb < 0.1,
        `equalizer, 10 s: stream ${perSecond(streamMs)} ms/s; batch with WebAssembly values ${perSecond(wasmBatch.stats.totalMs)} ms/s (${exact ? 'bit-identical' : 'DIFFERS'}); `
        + `batch with WebGPU values ${perSecond(gpuBatch.stats.totalMs)} ms/s (${gpuBatch.stats.rounds} rounds, ${gpuBatch.stats.values} values over ${gpuBatch.stats.fitted} windows, `
        + `${perSecond(gpuBatch.stats.evaluateMs)} ms/s on the GPU; WebAssembly values ${perSecond(wasmBatch.stats.evaluateMs)} ms/s), output within ${relative.toExponential(1)} of its RMS, band levels within ${bandDb.toFixed(3)} dB; `
        + `a GPU round trip at least ${floorMs.toFixed(2)} ms`);
      gpu.destroy();
    }
  } catch (error) {
    check(false, `FAFT tiers: ${String(error)}`);
  }

  check(crossOriginIsolated, `crossOriginIsolated = ${crossOriginIsolated}`);
  return { ok, details };
}

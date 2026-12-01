// Owns the AudioContext, the analyzer worklet and every capture source (input devices and test tones).
// Each source gets its own analyzer node; analysis frames are delivered to subscribers.

import { DEFAULT_TRANSITION_LIMITS, minimumTransitionNanos } from 'projx-node-helper/spatial';
import type { DjClockReply } from '../../shared/ipc.ts';
import type { AnalyzerOptions, AnalyzerReport } from './analyzer-types.ts';
import { captureOutputClock, ProgramOutputClock, type OutputClock } from './output-clock.ts';
import { tapProgram, type ProgramPacket } from './program-encoder.ts';

export const FFT_SIZE = 2048;
export const REPORTS_PER_SECOND = 30;
/** Upper bound requested from devices; Chromium may deliver fewer channels (see dj-app/AGENTS.md). */
const MAX_CAPTURE_CHANNELS = 32;

export interface AnalysisFrame extends AnalyzerReport {
  sourceId: string;
  sampleRate: number;
  fftSize: number;
}

export interface CaptureSource {
  id: string;
  label: string;
  channelCount: number;
  kind: 'device' | 'tone';
}

interface ActiveSource extends CaptureSource {
  stream: MediaStream | undefined;
  nodes: AudioNode[];
  /** The node whose signal it contributes (into the analyzer, and the DJ set's mix). */
  output: AudioNode;
}

/** Points per ramp curve: the quintic is smooth, so the audio graph's linear interpolation between them is exact to µs. */
const RAMP_POINTS = 512;

/**
 * The DJ set through this computer (docs/PROTOCOL.md §10.7): every source mixed and delayed to the
 * output, the delay moved only along §9.6's quintic ramps, never written as a jump.
 */
interface DjSetOutput {
  mix: GainNode;
  delay: DelayNode;
  /** Where its delay is heading, and when (context time) the ramp there ends. */
  targetS: number;
  rampEndS: number;
  stopProgram?: () => void;
}

// Chromium implements these secure-context properties. The DOM declarations omit them.
type RoutableAudioContext = AudioContext & {
  readonly sinkId?: string | { type: 'none' };
  setSinkId?(deviceId: string): Promise<void>;
};

export class AudioEngine {
  #context: AudioContext | undefined;
  #wasmBytes: ArrayBuffer | undefined;
  #sink: GainNode | undefined;
  #starting: Promise<AudioContext> | undefined;
  readonly #sources = new Map<string, ActiveSource>();
  readonly #listeners = new Set<(frame: AnalysisFrame) => void>();
  #nextToneId = 1;
  #djSet: DjSetOutput | undefined;
  #requestedDjSetDelayS: number | null = null;
  #djSetOutputUnavailable = false;

  static async listInputDevices(): Promise<MediaDeviceInfo[]> {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((device) => device.kind === 'audioinput');
  }

  async listDjSetOutputs(): Promise<MediaDeviceInfo[]> {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter(({ kind, deviceId }) => kind === 'audiooutput' && deviceId && deviceId !== 'default');
  }

  get sources(): CaptureSource[] {
    return [...this.#sources.values()].map(({ id, label, channelCount, kind }) => ({ id, label, channelCount, kind }));
  }

  get sampleRate(): number | undefined {
    return this.#context?.sampleRate;
  }

  onAnalysis(listener: (frame: AnalysisFrame) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Creates the context, loads the worklet and fetches the DSP module once. */
  ensureStarted(): Promise<AudioContext> {
    this.#starting ??= (async () => {
      const context = new AudioContext({ latencyHint: 'interactive' });
      const [wasm] = await Promise.all([
        fetch('projx-dsp.wasm').then((response) => response.arrayBuffer()),
        context.audioWorklet.addModule('analyzer-worklet.js'),
      ]);
      this.#wasmBytes = wasm;
      // Analyzer outputs are silent; routing them to a muted sink keeps the graph pulling them.
      this.#sink = new GainNode(context, { gain: 0 });
      this.#sink.connect(context.destination);
      await context.resume();
      this.#context = context;
      return context;
    })();
    return this.#starting;
  }

  /** Captures an input device with all processing disabled (raw line/mic signal). */
  async addInputDevice(device: MediaDeviceInfo): Promise<CaptureSource> {
    const context = await this.ensureStarted();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: { exact: device.deviceId },
        channelCount: { ideal: MAX_CAPTURE_CHANNELS },
        sampleRate: { ideal: context.sampleRate },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    const track = stream.getAudioTracks()[0];
    const channelCount = track?.getSettings().channelCount ?? 2;
    const source = new MediaStreamAudioSourceNode(context, { mediaStream: stream });
    return this.#attach(
      { id: `device:${device.deviceId}`, label: device.label || 'Audio input', channelCount, kind: 'device' },
      source,
      stream,
    );
  }

  /** Adds a sine test tone; used by the smoke test and for checking meters without inputs. */
  async addTestTone(frequency: number, amplitude: number): Promise<CaptureSource> {
    const context = await this.ensureStarted();
    const oscillator = new OscillatorNode(context, { frequency });
    const gain = new GainNode(context, { gain: amplitude });
    oscillator.connect(gain);
    oscillator.start();
    const id = `tone:${this.#nextToneId++}`;
    return this.#attach({ id, label: `Test tone ${Math.round(frequency)} Hz`, channelCount: 1, kind: 'tone' }, gain, undefined, [
      oscillator,
    ]);
  }

  removeSource(id: string): void {
    const source = this.#sources.get(id);
    if (!source) {
      return;
    }
    this.#sources.delete(id);
    for (const node of source.nodes) {
      node.disconnect();
      if (node instanceof OscillatorNode) {
        node.stop();
      }
    }
    source.stream?.getTracks().forEach((track) => track.stop());
  }

  async close(): Promise<void> {
    await this.setDjSet(null);
    for (const id of [...this.#sources.keys()]) {
      this.removeSource(id);
    }
    await this.#context?.close();
    this.#context = undefined;
    this.#starting = undefined;
  }

  /** Applies the PA route before the party starts and the mix is connected. */
  async prepareDjSetOutput(deviceId: string): Promise<void> {
    const context: RoutableAudioContext = await this.ensureStarted();
    try {
      if (typeof context.setSinkId === 'function') {
        if (context.sinkId !== deviceId) {
          if (this.#djSet) throw new Error('The DJ set is already playing');
          await context.setSinkId(deviceId);
        }
      } else if (deviceId) {
        throw new Error('Audio output selection is unavailable');
      }
    } catch (error) {
      throw new Error('Cannot use the selected DJ set output. Choose an available output in Network.', { cause: error });
    }
    this.#djSetOutputUnavailable = false;
  }

  /** Holds the mix disconnected until another output is prepared. */
  disableDjSetOutput(): void {
    this.#djSetOutputUnavailable = true;
    void this.setDjSet(null);
  }

  async measureDjSetClock(probe: () => Promise<DjClockReply>): Promise<OutputClock | null> {
    const set = this.#djSet;
    const context = this.#context;
    if (!set || !context) return null;
    const clock = await captureOutputClock(context, probe);
    return this.#djSet === set ? clock : null;
  }

  /** Opens a local program consumer for the active LAN PA and its current clock mapping. */
  async startProgramEncoding(
    probe: () => Promise<DjClockReply>,
    onPacket: (packet: ProgramPacket) => void,
    onError: (error: Error) => void,
  ): Promise<() => void> {
    const set = this.#djSet;
    if (!set) throw new Error('The DJ set is not playing through projX');
    const readClock = () => this.measureDjSetClock(probe);
    const sample = await readClock();
    const clock = sample && ProgramOutputClock.start(sample);
    if (!clock || set !== this.#djSet) throw new Error('The LAN output clock is unavailable');
    if (set.stopProgram) throw new Error('The program is already being encoded');
    const disconnect = tapProgram(set.mix, this.#sink!, clock, readClock, onPacket, (error) => {
      set.stopProgram = undefined;
      onError(error);
    });
    const stop = () => {
      if (set.stopProgram === stop) set.stopProgram = undefined;
      disconnect();
    };
    set.stopProgram = stop;
    return stop;
  }

  /**
   * Plays every source through this computer's output as the DJ set, starting at its window minimum (0),
   * or stops it (null). `maxDelayS` is its look-ahead: the delay line's length.
   */
  async setDjSet(maxDelayS: number | null): Promise<void> {
    this.#requestedDjSetDelayS = maxDelayS;
    if (maxDelayS === null) {
      if (this.#djSet) {
        const { mix, delay } = this.#djSet;
        this.#djSet.stopProgram?.();
        for (const source of this.#sources.values()) source.output.disconnect(mix);
        mix.disconnect();
        delay.disconnect();
        this.#djSet = undefined;
      }
      return;
    }
    if (this.#djSet || this.#djSetOutputUnavailable) return;
    const context = await this.ensureStarted();
    if (this.#djSet || this.#djSetOutputUnavailable || this.#requestedDjSetDelayS !== maxDelayS) return;
    const mix = new GainNode(context, { gain: 1 });
    const delay = new DelayNode(context, { maxDelayTime: Math.max(0.05, maxDelayS + 0.05), delayTime: 0 });
    mix.connect(delay).connect(context.destination);
    for (const source of this.#sources.values()) source.output.connect(mix);
    this.#djSet = { mix, delay, targetS: 0, rampEndS: context.currentTime };
  }

  /**
   * Moves the DJ set's delay to `targetS` along the §9.6 quintic ramp, d(v) = d₀ + Δ·(10v³ − 15v⁴ + 6v⁵)
   * over the minimum duration its limits allow (r_max, a_max); a target arriving mid-ramp starts when the
   * ramp ends. The delay line resamples while it moves (rate 1 − ḋ, inaudible at r_max = 0.001).
   * Returns when (context time) the new delay is reached.
   */
  rampDjSet(targetS: number): number | null {
    const set = this.#djSet;
    const context = this.#context;
    if (!set || !context) return null;
    const from = set.targetS;
    const delta = Math.min(targetS, set.delay.delayTime.maxValue) - from;
    if (delta === 0) return set.rampEndS;
    const durationS = minimumTransitionNanos(Math.round(delta * 1e9), DEFAULT_TRANSITION_LIMITS) / 1e9;
    const startS = Math.max(context.currentTime + 0.01, set.rampEndS);
    const curve = new Float32Array(RAMP_POINTS + 1);
    for (let i = 0; i <= RAMP_POINTS; i++) {
      const v = i / RAMP_POINTS;
      curve[i] = from + delta * v * v * v * (10 + v * (-15 + 6 * v));
    }
    set.delay.delayTime.setValueCurveAtTime(curve, startS, durationS);
    set.targetS = from + delta;
    set.rampEndS = startS + durationS;
    return set.rampEndS;
  }

  /** The DJ set's delay now (it may be ramping), seconds; null when it does not play through this computer. */
  get djSetDelayS(): number | null {
    return this.#djSet ? this.#djSet.delay.delayTime.value : null;
  }

  #attach(
    info: CaptureSource,
    output: AudioNode,
    stream: MediaStream | undefined,
    extraNodes: AudioNode[] = [],
  ): CaptureSource {
    const context = this.#context!;
    const options: AnalyzerOptions = {
      wasmBytes: this.#wasmBytes!,
      fftSize: FFT_SIZE,
      reportIntervalFrames: Math.round(context.sampleRate / REPORTS_PER_SECOND),
      channelCount: info.channelCount,
    };
    const analyzer = new AudioWorkletNode(context, 'projx-analyzer', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: info.channelCount,
      channelCountMode: 'explicit',
      channelInterpretation: 'discrete',
      processorOptions: options,
    });
    analyzer.port.onmessage = (event: MessageEvent<AnalyzerReport>) => {
      const frame: AnalysisFrame = { ...event.data, sourceId: info.id, sampleRate: context.sampleRate, fftSize: FFT_SIZE };
      for (const listener of this.#listeners) {
        listener(frame);
      }
    };
    output.connect(analyzer);
    analyzer.connect(this.#sink!);
    if (this.#djSet) output.connect(this.#djSet.mix);
    this.#sources.set(info.id, { ...info, stream, output, nodes: [...extraNodes, output, analyzer] });
    return info;
  }
}

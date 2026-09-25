// Owns the AudioContext, the analyzer worklet and every capture source (input devices and test tones).
// Each source gets its own analyzer node; analysis frames are delivered to subscribers.

import type { AnalyzerOptions, AnalyzerReport } from './analyzer-types.ts';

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
}

export class AudioEngine {
  #context: AudioContext | undefined;
  #wasmBytes: ArrayBuffer | undefined;
  #sink: GainNode | undefined;
  #starting: Promise<AudioContext> | undefined;
  readonly #sources = new Map<string, ActiveSource>();
  readonly #listeners = new Set<(frame: AnalysisFrame) => void>();
  #nextToneId = 1;

  static async listInputDevices(): Promise<MediaDeviceInfo[]> {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((device) => device.kind === 'audioinput');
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
        fetch('appx-dsp.wasm').then((response) => response.arrayBuffer()),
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
    for (const id of [...this.#sources.keys()]) {
      this.removeSource(id);
    }
    await this.#context?.close();
    this.#context = undefined;
    this.#starting = undefined;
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
    const analyzer = new AudioWorkletNode(context, 'appx-analyzer', {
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
    this.#sources.set(info.id, { ...info, stream, nodes: [...extraNodes, output, analyzer] });
    return info;
  }
}

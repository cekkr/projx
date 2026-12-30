import { PROGRAM_FORMATS, type ProgramLayout } from '../../shared/program-layout.ts';
import type { DjSetDelay } from './dj-set-delay.ts';
import { PROGRAM_CLOCK_REFRESH_MS, type OutputClock, type ProgramOutputClock } from './output-clock.ts';
import { createProgramBuffer, PROGRAM_FRAME_US, type OpusStreamConfig, type ProgramEncoderMessage } from './program-buffer.ts';

export interface ProgramPacket {
  sequence: number;
  /** Hardware position on the undelayed mix grid. */
  referenceNanos: bigint;
  /** Position through the PA delay line, before acoustic latency. */
  outputReferenceNanos: bigint;
  /** From the audio graph taking in a sample to its undelayed hardware position, fixed for the stream. */
  paLatencyNanos: number;
  /** One 10 ms slot of the program, framed for its layout (PROTOCOL §11.1). */
  payload: Uint8Array<ArrayBuffer>;
  /** Present on the first packet and when a capture gap starts a new Opus stream. */
  decoderConfig?: OpusStreamConfig;
}

export function tapProgram(
  mix: AudioNode,
  layout: ProgramLayout,
  mutedSink: AudioNode,
  timing: DjSetDelay,
  clock: ProgramOutputClock,
  paLatencyNanos: number,
  readClock: () => Promise<OutputClock | null>,
  onPacket: (packet: ProgramPacket) => void,
  onError: (error: Error) => void,
): () => void {
  const context = mix.context;
  const buffer = createProgramBuffer(context.sampleRate, PROGRAM_FORMATS[layout].channels);
  const packetsInFlight = new Int32Array(buffer.packetsInFlight);
  const tap = new AudioWorkletNode(context, 'projx-program-tap', {
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
    channelCount: buffer.channels, channelCountMode: 'explicit', channelInterpretation: 'speakers',
    processorOptions: buffer,
  });
  const worker = new Worker(new URL('./program-encoder-worker.js', import.meta.url), { type: 'module' });
  let stopped = false;
  let mixConnected = false;
  let readingClock = false;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  // This maintains the hardware clock mapping. The audio graph owns rendering and playback.
  const refreshClock = async () => {
    if (stopped || readingClock) return;
    readingClock = true;
    try {
      const sample = await readClock();
      if (!stopped && sample) clock.refresh(sample);
    } catch {
      // The packet path retires a mapping whose refreshes stop succeeding.
    } finally {
      readingClock = false;
    }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(refreshTimer);
    context.removeEventListener('statechange', checkContext);
    if (mixConnected) mix.disconnect(tap);
    tap.disconnect();
    worker.terminate();
  };
  const fail = (message: string) => {
    if (stopped) return;
    stop();
    onError(new Error(message));
  };
  const checkContext = () => {
    if (context.state !== 'running') fail('The PA audio clock stopped');
  };
  worker.onmessage = ({ data }: MessageEvent<ProgramEncoderMessage>) => {
    if (stopped) return;
    if (data.type === 'error') {
      fail(data.message);
      return;
    }
    const { sequence, payload, decoderConfig } = data;
    const delayNanos = timing.stampDelayNanos(sequence * PROGRAM_FRAME_US / 1e6);
    const stamp = clock.stamp(sequence, delayNanos);
    if (!stamp) {
      fail('The LAN output clock is stale or outside the program range');
      return;
    }
    try {
      onPacket({ sequence, ...stamp, paLatencyNanos, payload, decoderConfig });
    } finally {
      Atomics.sub(packetsInFlight, 0, 1);
    }
  };
  worker.onerror = ({ message }) => fail(message || 'The Opus encoder worker could not start');
  tap.onprocessorerror = () => fail('The program audio tap stopped');
  try {
    mix.connect(tap);
    mixConnected = true;
    tap.connect(mutedSink);
    context.addEventListener('statechange', checkContext);
    worker.postMessage({ buffer, sampleRate: context.sampleRate, layout });
    refreshTimer = setInterval(refreshClock, PROGRAM_CLOCK_REFRESH_MS);
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}

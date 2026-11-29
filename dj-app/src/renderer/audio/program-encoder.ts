import { programReferenceNanos, type OutputClock } from './output-clock.ts';
import { createProgramBuffer, type OpusStreamConfig, type ProgramEncoderMessage } from './program-buffer.ts';

export interface ProgramPacket {
  sequence: number;
  referenceNanos: bigint;
  payload: Uint8Array<ArrayBuffer>;
  /** Present on the first packet and when a capture gap starts a new Opus stream. */
  decoderConfig?: OpusStreamConfig;
}

export function tapProgram(
  mix: AudioNode,
  mutedSink: AudioNode,
  clock: OutputClock,
  onPacket: (packet: ProgramPacket) => void,
  onError: (error: Error) => void,
): () => void {
  const context = mix.context;
  const buffer = createProgramBuffer(context.sampleRate);
  const packetsInFlight = new Int32Array(buffer.packetsInFlight);
  const tap = new AudioWorkletNode(context, 'projx-program-tap', {
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
    channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers',
    processorOptions: buffer,
  });
  const worker = new Worker(new URL('./program-encoder-worker.js', import.meta.url), { type: 'module' });
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    context.removeEventListener('statechange', checkContext);
    mix.disconnect(tap);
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
    const referenceNanos = programReferenceNanos(data.sequence, clock);
    if (referenceNanos === undefined) {
      fail('The program packet is outside the LAN clock range');
      return;
    }
    const { sequence, payload, decoderConfig } = data;
    try {
      onPacket({ sequence, referenceNanos, payload, decoderConfig });
    } finally {
      Atomics.sub(packetsInFlight, 0, 1);
    }
  };
  worker.onerror = ({ message }) => fail(message || 'The Opus encoder worker could not start');
  tap.onprocessorerror = () => fail('The program audio tap stopped');
  mix.connect(tap).connect(mutedSink);
  context.addEventListener('statechange', checkContext);
  try {
    worker.postMessage({ buffer, sampleRate: context.sampleRate });
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}

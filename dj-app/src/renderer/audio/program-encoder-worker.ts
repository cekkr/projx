import {
  announcedPreSkip, CALIBRATION_FRAMES_10MS, calibrationTone, measureLag, OPUS_RATE, opusPreSkip, withPreSkip,
} from './codec-delay.ts';
import { joinPackets, PROGRAM_FORMATS, type ProgramLayout } from '../../shared/program-layout.ts';
import {
  PROGRAM_BUFFER_CAPACITY, PROGRAM_FRAME_US, ProgramBufferReader, type OpusStreamConfig,
  type ProgramBuffer, type ProgramEncoderMessage,
} from './program-buffer.ts';

const worker = globalThis as unknown as DedicatedWorkerGlobalScope;
const MAX_IN_FLIGHT = 8;

function fail(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  worker.postMessage({ type: 'error', message } satisfies ProgramEncoderMessage);
  worker.close();
}

function headerBytes(description: AllowSharedBufferSource): Uint8Array<ArrayBuffer> {
  const view = ArrayBuffer.isView(description)
    ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
    : new Uint8Array(description);
  return view.slice();
}

/**
 * Encodes a test tone, in every channel, with the stream's configuration and decodes it without the header, so the lag includes
 * any input resampling Chromium leaves out of its pre-skip (44.1 kHz). Returns the header's and the measured
 * pre-skip (PROTOCOL §10.2).
 */
async function measureEncoderDelay(config: AudioEncoderConfig, framesPerPacket: number): Promise<{ header: number; measured: number }> {
  const channels = config.numberOfChannels;
  const tone = calibrationTone(config.sampleRate, CALIBRATION_FRAMES_10MS * framesPerPacket);
  const chunks: EncodedAudioChunk[] = [];
  let header: number | undefined;
  let failure: unknown;
  const encoder = new AudioEncoder({
    output: (chunk, metadata) => {
      chunks.push(chunk);
      const description = metadata?.decoderConfig?.description;
      if (description && header === undefined) header = opusPreSkip(headerBytes(description));
    },
    error: (error) => { failure = error; },
  });
  try {
    encoder.configure(config);
    for (let i = 0; i < CALIBRATION_FRAMES_10MS; i++) {
      const data = new Float32Array(framesPerPacket * channels);
      for (let c = 0; c < channels; c++) data.set(tone.subarray(i * framesPerPacket, (i + 1) * framesPerPacket), c * framesPerPacket);
      const audio = new AudioData({
        format: 'f32-planar', sampleRate: config.sampleRate, numberOfFrames: framesPerPacket, numberOfChannels: channels,
        timestamp: i * PROGRAM_FRAME_US, data,
      });
      try {
        encoder.encode(audio);
      } finally {
        audio.close();
      }
    }
    await encoder.flush();
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
  if (failure) throw failure;
  if (header === undefined) throw new Error('The Opus encoder did not supply its decoder configuration');

  const decoded: Float32Array[] = [];
  const decoder = new AudioDecoder({
    output: (audio) => {
      const samples = new Float32Array(audio.numberOfFrames);
      audio.copyTo(samples, { planeIndex: 0, format: 'f32-planar' });
      decoded.push(samples);
      audio.close();
    },
    error: (error) => { failure = error; },
  });
  try {
    // Without the header the decoder keeps the pre-skip, so the lag is the encoder's whole delay.
    decoder.configure({ codec: 'opus', sampleRate: OPUS_RATE, numberOfChannels: channels });
    for (const chunk of chunks) decoder.decode(chunk);
    await decoder.flush();
  } finally {
    if (decoder.state !== 'closed') decoder.close();
  }
  if (failure) throw failure;
  const joined = new Float32Array(decoded.reduce((n, samples) => n + samples.length, 0));
  let offset = 0;
  for (const samples of decoded) {
    joined.set(samples, offset);
    offset += samples.length;
  }
  return { header, measured: announcedPreSkip(header, measureLag(joined)) };
}

interface ProgramSource {
  buffer: ProgramBuffer;
  sampleRate: number;
  layout: ProgramLayout;
}

async function encodeProgram({ buffer, sampleRate, layout }: ProgramSource): Promise<void> {
  const { channelsPerStream, bitrates } = PROGRAM_FORMATS[layout];
  const configs = await Promise.all(bitrates.map(async (bitrate) => {
    const config: AudioEncoderConfig = {
      codec: 'opus', sampleRate, numberOfChannels: channelsPerStream, bitrate,
      opus: { format: 'opus', frameDuration: PROGRAM_FRAME_US },
    };
    const support = await AudioEncoder.isConfigSupported(config);
    if (!support.supported) throw new Error(`Opus encoding is unavailable at ${sampleRate} Hz`);
    return support.config ?? config;
  }));
  // The packets of a slot share one header, so their encoders must share one delay.
  const delays = await Promise.all(configs.map((config) => measureEncoderDelay(config, buffer.framesPerPacket)));
  const preSkip = delays[0]!;
  if (delays.some(({ header, measured }) => header !== preSkip.header || Math.abs(measured - preSkip.measured) > 1)) {
    throw new Error('The Opus encoders of one program differ in delay');
  }
  const reader = new ProgramBufferReader(buffer);
  const pcm = new Float32Array(buffer.framesPerPacket * buffer.channels);
  const samplesPerStream = buffer.framesPerPacket * channelsPerStream;
  const packetsInFlight = new Int32Array(buffer.packetsInFlight);
  let stream: ReturnType<typeof startStream> | undefined;

  function startStream(firstSequence: number) {
    /** Each encoder's packets from `nextPacket` on, until every one has coded the slot. */
    const coded: Uint8Array<ArrayBuffer>[][] = configs.map(() => []);
    let description: Uint8Array<ArrayBuffer> | undefined;

    const checkHeader = (config: AudioDecoderConfig | undefined): boolean => {
      if (!config?.description || config.codec !== 'opus' || config.numberOfChannels !== channelsPerStream) {
        fail(new Error('The Opus encoder did not supply its decoder configuration'));
        return false;
      }
      const bytes = headerBytes(config.description);
      if (opusPreSkip(bytes) !== preSkip.header) {
        fail(new Error('The Opus encoder changed its pre-skip after the delay was measured'));
        return false;
      }
      // Announce the encoder's measured delay, which includes input resampling (PROTOCOL §10.2).
      description ??= withPreSkip(bytes, preSkip.measured);
      return true;
    };

    const encoders = configs.map((config, index) => {
      const encoder = new AudioEncoder({
        error: fail,
        output: (chunk, metadata) => {
          if (stream !== active) return;
          const sequence = active.nextPacket + coded[index]!.length;
          const expectedTimestamp = (sequence - firstSequence) * PROGRAM_FRAME_US;
          // Chromium can truncate a converted timestamp by one microsecond at 44.1 kHz.
          if (chunk.duration === null || Math.abs(chunk.duration - PROGRAM_FRAME_US) > 1
            || Math.abs(chunk.timestamp - expectedTimestamp) > 1 || sequence > active.lastInput) {
            fail(new Error(
              `Opus returned ${chunk.duration} µs at ${chunk.timestamp} µs while encoding sequence ${sequence} with input through ${active.lastInput}`,
            ));
            return;
          }
          if (sequence === firstSequence && !checkHeader(metadata?.decoderConfig)) return;
          const packet = new Uint8Array(chunk.byteLength);
          chunk.copyTo(packet);
          coded[index]!.push(packet);
          if (coded.every((packets) => packets.length > 0)) publish();
        },
      });
      encoder.configure(config);
      return encoder;
    });

    const publish = () => {
      const sequence = active.nextPacket++;
      const payload = joinPackets(coded.map((packets) => packets.shift()!));
      const decoderConfig: OpusStreamConfig | undefined = sequence === firstSequence
        ? { codec: 'opus', layout, sampleRate: OPUS_RATE, numberOfChannels: channelsPerStream, description: description! }
        : undefined;
      const transfer = decoderConfig ? [payload.buffer, decoderConfig.description.buffer] : [payload.buffer];
      worker.postMessage({ type: 'packet', sequence, payload, decoderConfig } satisfies ProgramEncoderMessage, transfer);
    };

    const active = { encoders, firstSequence, nextPacket: firstSequence, lastInput: firstSequence - 1 };
    return active;
  }

  const encode = (sequence: number, samples: Float32Array) => {
    if (stream && sequence !== stream.lastInput + 1) {
      // WebCodecs expects a continuous timeline. A gap starts a new decoder configuration.
      for (const encoder of stream.encoders) encoder.close();
      Atomics.sub(packetsInFlight, 0, stream.lastInput + 1 - stream.nextPacket);
      stream = undefined;
    }
    if (Atomics.load(packetsInFlight, 0) >= MAX_IN_FLIGHT) return;
    stream ??= startStream(sequence);
    pcm.set(samples);
    for (const [index, encoder] of stream.encoders.entries()) {
      const audio = new AudioData({
        format: 'f32-planar', sampleRate, numberOfFrames: buffer.framesPerPacket, numberOfChannels: channelsPerStream,
        timestamp: (sequence - stream.firstSequence) * PROGRAM_FRAME_US,
        data: pcm.subarray(index * samplesPerStream, (index + 1) * samplesPerStream),
      });
      try {
        encoder.encode(audio);
      } finally {
        audio.close();
      }
    }
    stream.lastInput = sequence;
    Atomics.add(packetsInFlight, 0, 1);
  };

  // Frames captured while the delay was measured. A full buffer means the writer dropped the frames after
  // them, so they are discarded rather than starting an Opus stream that the gap would restart at once.
  const captured: Array<{ sequence: number; samples: Float32Array }> = [];
  while (reader.read((sequence, samples) => captured.push({ sequence, samples: samples.slice() }))) {
    // Drain what arrived during the measurement.
  }
  if (captured.length < PROGRAM_BUFFER_CAPACITY) for (const { sequence, samples } of captured) encode(sequence, samples);

  for (;;) {
    while (reader.read(encode)) {
      // Drain complete frames, then let the encoder callbacks run while waiting for the worklet.
    }
    await reader.waitForFrame();
  }
}

worker.onmessage = (event: MessageEvent<ProgramSource>) => {
  worker.onmessage = null;
  void encodeProgram(event.data).catch(fail);
};

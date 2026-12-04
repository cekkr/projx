import {
  announcedPreSkip, CALIBRATION_FRAMES_10MS, calibrationTone, measureLag, OPUS_RATE, opusPreSkip, withPreSkip,
} from './codec-delay.ts';
import {
  PROGRAM_BITRATE, PROGRAM_BUFFER_CAPACITY, PROGRAM_FRAME_US, ProgramBufferReader, type OpusStreamConfig,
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
 * Encodes a test tone with the stream's configuration and decodes it without the header, so the lag includes
 * any input resampling Chromium leaves out of its pre-skip (44.1 kHz). Returns the header's and the measured
 * pre-skip (PROTOCOL §10.2).
 */
async function measureEncoderDelay(config: AudioEncoderConfig, framesPerPacket: number): Promise<{ header: number; measured: number }> {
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
      const audio = new AudioData({
        format: 'f32', sampleRate: config.sampleRate, numberOfFrames: framesPerPacket, numberOfChannels: 1,
        timestamp: i * PROGRAM_FRAME_US, data: tone.subarray(i * framesPerPacket, (i + 1) * framesPerPacket),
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
    decoder.configure({ codec: 'opus', sampleRate: OPUS_RATE, numberOfChannels: 1 });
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

async function encodeProgram({ buffer, sampleRate }: { buffer: ProgramBuffer; sampleRate: number }): Promise<void> {
  const config: AudioEncoderConfig = {
    codec: 'opus', sampleRate, numberOfChannels: 1, bitrate: PROGRAM_BITRATE,
    opus: { format: 'opus', frameDuration: PROGRAM_FRAME_US },
  };
  const support = await AudioEncoder.isConfigSupported(config);
  if (!support.supported) throw new Error(`Opus encoding is unavailable at ${sampleRate} Hz`);
  const preSkip = await measureEncoderDelay(support.config ?? config, buffer.framesPerPacket);
  const reader = new ProgramBufferReader(buffer);
  const pcm = new Float32Array(buffer.framesPerPacket);
  const packetsInFlight = new Int32Array(buffer.packetsInFlight);
  let stream: ReturnType<typeof startStream> | undefined;

  function startStream(firstSequence: number) {
    const encoder = new AudioEncoder({
      error: fail,
      output: (chunk, metadata) => {
        if (stream !== active) return;
        const sequence = active.nextPacket;
        const expectedTimestamp = (sequence - firstSequence) * PROGRAM_FRAME_US;
        // Chromium can truncate a converted timestamp by one microsecond at 44.1 kHz.
        if (chunk.duration === null || Math.abs(chunk.duration - PROGRAM_FRAME_US) > 1
          || Math.abs(chunk.timestamp - expectedTimestamp) > 1 || sequence > active.lastInput) {
          fail(new Error(
            `Opus returned ${chunk.duration} µs at ${chunk.timestamp} µs while encoding sequence ${active.nextPacket} with input through ${active.lastInput}`,
          ));
          return;
        }
        let decoderConfig: OpusStreamConfig | undefined;
        if (sequence === firstSequence) {
          const cfg = metadata?.decoderConfig;
          const description = cfg?.description;
          if (!description || cfg.codec !== 'opus' || cfg.numberOfChannels !== 1) {
            fail(new Error('The Opus encoder did not supply its decoder configuration'));
            return;
          }
          const bytes = headerBytes(description);
          if (opusPreSkip(bytes) !== preSkip.header) {
            fail(new Error('The Opus encoder changed its pre-skip after the delay was measured'));
            return;
          }
          // Announce the encoder's measured delay, which includes input resampling (PROTOCOL §10.2).
          decoderConfig = {
            codec: 'opus', sampleRate: cfg.sampleRate, numberOfChannels: 1, description: withPreSkip(bytes, preSkip.measured),
          };
        }
        const payload = new Uint8Array(chunk.byteLength);
        chunk.copyTo(payload);
        const transfer = decoderConfig ? [payload.buffer, decoderConfig.description.buffer] : [payload.buffer];
        worker.postMessage({ type: 'packet', sequence, payload, decoderConfig } satisfies ProgramEncoderMessage, transfer);
        active.nextPacket++;
      },
    });
    const active = { encoder, firstSequence, nextPacket: firstSequence, lastInput: firstSequence - 1 };
    encoder.configure(support.config ?? config);
    return active;
  }

  const encode = (sequence: number, samples: Float32Array) => {
    if (stream && sequence !== stream.lastInput + 1) {
      // WebCodecs expects a continuous timeline. A gap starts a new decoder configuration.
      stream.encoder.close();
      Atomics.sub(packetsInFlight, 0, stream.lastInput + 1 - stream.nextPacket);
      stream = undefined;
    }
    if (Atomics.load(packetsInFlight, 0) >= MAX_IN_FLIGHT) return;
    stream ??= startStream(sequence);
    pcm.set(samples);
    const audio = new AudioData({
      format: 'f32', sampleRate, numberOfFrames: pcm.length, numberOfChannels: 1,
      timestamp: (sequence - stream.firstSequence) * PROGRAM_FRAME_US, data: pcm,
    });
    try {
      stream.encoder.encode(audio);
      stream.lastInput = sequence;
      Atomics.add(packetsInFlight, 0, 1);
    } finally {
      audio.close();
    }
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

worker.onmessage = (event: MessageEvent<{ buffer: ProgramBuffer; sampleRate: number }>) => {
  worker.onmessage = null;
  void encodeProgram(event.data).catch(fail);
};

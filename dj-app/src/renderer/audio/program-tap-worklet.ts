import { ProgramBufferWriter, type ProgramBuffer } from './program-buffer.ts';

class ProgramTap extends AudioWorkletProcessor {
  readonly #writer: ProgramBufferWriter;

  constructor(options: { processorOptions?: unknown }) {
    super();
    this.#writer = new ProgramBufferWriter(options.processorOptions as ProgramBuffer);
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    this.#writer.write(inputs[0]?.[0], currentFrame, outputs[0]![0]!.length);
    // Leave the output silent. It only keeps the tap connected to the rendering graph.
    return true;
  }
}

registerProcessor('projx-program-tap', ProgramTap);

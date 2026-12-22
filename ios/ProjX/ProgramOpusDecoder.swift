import AVFAudio
import AudioToolbox
import Foundation
import ProjXCore

/// Owns one codec instance per Opus packet of a slot (three for surround). Use on a serialized decode worker.
final class ProgramOpusDecoder {
    private var state: ProgramOpusDecoderState
    private var decoders: [OpusStreamDecoder]

    var isUsable: Bool { !decoders.isEmpty }

    init?(stream: ProgramStream) {
        let layout = stream.layout
        decoders = (0..<layout.streamCount).compactMap { _ in OpusStreamDecoder(channels: layout.channelsPerStream) }
        guard decoders.count == layout.streamCount else { return nil }
        state = ProgramOpusDecoderState(stream: stream)
    }

    func decode(_ slot: ProgramDecodeSlot) -> ProgramOpusDecode? {
        guard isUsable else { return nil }
        var failed = false
        let decode = state.decode(slot) { [decoders] index, payload in
            let frame = decoders[index].decode(payload)
            failed = failed || frame == nil
            return frame
        }
        // The streams of a slot stay in step, so one failure retires them all.
        if failed { decoders = [] }
        return decode
    }
}

/// One mono or stereo Opus stream.
private final class OpusStreamDecoder {
    private let converter: AVAudioConverter
    private let input: AVAudioCompressedBuffer
    private let output: AVAudioPCMBuffer
    private let channels: Int
    private var firstPacket = true

    init?(channels: Int) {
        let rate = Double(ProgramPcmFrame.sampleRate)
        let frames = UInt32(ProgramPcmFrame.framesPerSlot)
        var description = AudioStreamBasicDescription()
        description.mSampleRate = rate
        description.mFormatID = kAudioFormatOpus
        description.mFramesPerPacket = frames
        description.mChannelsPerFrame = UInt32(channels)
        guard let source = AVAudioFormat(streamDescription: &description),
              let destination = AVAudioFormat(
                  commonFormat: .pcmFormatInt16, sampleRate: rate, channels: AVAudioChannelCount(channels), interleaved: true
              ),
              let converter = AVAudioConverter(from: source, to: destination),
              let output = AVAudioPCMBuffer(pcmFormat: destination, frameCapacity: frames) else { return nil }
        converter.primeMethod = .none
        self.converter = converter
        self.channels = channels
        input = AVAudioCompressedBuffer(format: source, packetCapacity: 1, maximumPacketSize: ProgramDatagram.maxPayloadBytes)
        self.output = output
    }

    func decode(_ payload: Data) -> ProgramPcmFrame? {
        guard let packetDescription = input.packetDescriptions else { return nil }
        payload.copyBytes(to: input.data.assumingMemoryBound(to: UInt8.self), count: payload.count)
        input.packetCount = 1
        input.byteLength = UInt32(payload.count)
        packetDescription.pointee = AudioStreamPacketDescription(
            mStartOffset: 0, mVariableFramesInPacket: 0, mDataByteSize: input.byteLength
        )
        output.frameLength = 0
        var supplied = false
        let status = converter.convert(to: output, error: nil) { [input] _, inputStatus in
            guard !supplied else {
                inputStatus.pointee = .noDataNow
                return nil
            }
            supplied = true
            inputStatus.pointee = .haveData
            return input
        }
        let count = Int(output.frameLength)
        let trim = ProgramPcmFrame.framesPerSlot - count
        // AudioToolbox can remove 2.5 ms of leading samples independently of the OpusHead.
        guard supplied, status == .haveData || status == .inputRanDry,
              trim == 0 || (firstPacket && trim == 120), let samples = output.int16ChannelData?[0] else { return nil }
        firstPacket = false
        return ProgramPcmFrame(
            samples: Array(UnsafeBufferPointer(start: samples, count: count * channels)), leadingTrimFrames: trim, channels: channels
        )
    }
}

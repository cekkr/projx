import AVFAudio
import AudioToolbox
import Foundation
import ProjXCore

/// Owns one codec instance. Use on a serialized decode worker.
final class ProgramOpusDecoder {
    private var state: ProgramOpusDecoderState
    private var converter: AVAudioConverter?
    private let input: AVAudioCompressedBuffer
    private let output: AVAudioPCMBuffer
    private var firstPacket = true

    var isUsable: Bool { converter != nil }

    init?(stream: ProgramStream) {
        let rate = Double(ProgramPcmFrame.sampleRate)
        let frames = UInt32(ProgramPcmFrame.framesPerSlot)
        var description = AudioStreamBasicDescription()
        description.mSampleRate = rate
        description.mFormatID = kAudioFormatOpus
        description.mFramesPerPacket = frames
        description.mChannelsPerFrame = 1
        guard let source = AVAudioFormat(streamDescription: &description),
              let destination = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: rate, channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: source, to: destination),
              let output = AVAudioPCMBuffer(pcmFormat: destination, frameCapacity: frames) else { return nil }
        converter.primeMethod = .none
        self.converter = converter
        input = AVAudioCompressedBuffer(format: source, packetCapacity: 1, maximumPacketSize: ProgramDatagram.maxPayloadBytes)
        self.output = output
        state = ProgramOpusDecoderState(stream: stream)
    }

    func decode(_ slot: ProgramDecodeSlot) -> ProgramOpusDecode? {
        guard let converter else { return nil }
        return state.decode(slot) { [self] payload in
            guard let frame = decodeRaw(payload, converter: converter) else {
                self.converter = nil
                return nil
            }
            return frame
        }
    }

    private func decodeRaw(_ payload: Data, converter: AVAudioConverter) -> ProgramPcmFrame? {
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
              trim == 0 || (firstPacket && trim == 120), let channel = output.int16ChannelData?[0] else { return nil }
        firstPacket = false
        return ProgramPcmFrame(
            samples: Array(UnsafeBufferPointer(start: channel, count: count)), leadingTrimFrames: trim
        )
    }
}

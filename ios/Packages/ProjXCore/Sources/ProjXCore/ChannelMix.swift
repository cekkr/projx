import Foundation

/// How a program's channels are laid out and carried (`docs/PROTOCOL.md` §11.1).
public enum ProgramLayout: String, Sendable, CaseIterable {
    case mono, stereo, surround

    /// Channels in PCM and plan order: M; L R; L R C LFE Ls Rs.
    public var channelCount: Int {
        switch self {
        case .mono: 1
        case .stereo: 2
        case .surround: 6
        }
    }

    /// Opus packets in one datagram, each with its own decoder.
    public var streamCount: Int { self == .surround ? 3 : 1 }
    /// Channels in each packet.
    public var channelsPerStream: Int { self == .mono ? 1 : 2 }

    /// The whole program in one loudspeaker: what a speaker without a channel mix plays.
    public var downmix: ChannelMix {
        let gains: [Double] = switch self {
        case .mono: [1]
        case .stereo: [0.5, 0.5]
        case .surround: [0.207, 0.207, 0.146, 0.146, 0.146, 0.146]
        }
        return ChannelMix(gains: gains, delaysNanos: Array(repeating: 0, count: gains.count))
    }

    /// How long the mixer holds the program back, so a channel can also play earlier than the common delay (§11.4).
    public var mixerLeadNanos: Int64 { self == .mono ? 0 : ChannelMix.maximumDelayNanos }

    /// The packets of one datagram payload, or `nil` when the framing is malformed.
    func packets(in payload: Data) -> [Data]? {
        guard self == .surround else { return payload.isEmpty ? nil : [payload] }
        var rest = payload[...]
        var packets: [Data] = []
        for _ in 0..<2 {
            guard rest.count >= 2 else { return nil }
            let length = Int(rest[rest.startIndex]) << 8 | Int(rest[rest.startIndex + 1])
            rest = rest.dropFirst(2)
            guard length > 0, rest.count > length else { return nil }
            packets.append(Data(rest.prefix(length)))
            rest = rest.dropFirst(length)
        }
        packets.append(Data(rest))
        return packets
    }
}

/// What one speaker plays of a stereo or surround program (`docs/PROTOCOL.md` §11.3–§11.4): a linear gain
/// per channel, and each channel's offset from the common delay.
public struct ChannelMix: Sendable, Equatable {
    public static let maximumDelayNanos: Int64 = 20_000_000
    static let sumTolerance = 1e-9

    public let gains: [Double]
    public let delaysNanos: [Int64]

    public init(gains: [Double], delaysNanos: [Int64]) {
        precondition(gains.count == delaysNanos.count, "one delay per channel")
        self.gains = gains
        self.delaysNanos = delaysNanos
    }

    /// Never louder than the program itself, with offsets the mixer can hold.
    public var isSafe: Bool {
        gains.allSatisfy { $0 >= 0 && $0 <= 1 } && gains.reduce(0, +) <= 1 + Self.sumTolerance
            && delaysNanos.allSatisfy { $0.magnitude <= Self.maximumDelayNanos.magnitude }
    }
}

/// Arrivals of the host's left and right loudspeakers at this microphone (`docs/PROTOCOL.md` §11.2).
public struct HostSides: Sendable, Equatable {
    public let leftNanos: Int64
    public let rightNanos: Int64
    /// One standard deviation of their difference, without the clock error they share.
    public let sigmaNanos: Int64

    public init(leftNanos: Int64, rightNanos: Int64, sigmaNanos: Int64) {
        precondition((0...AcousticLimits.maxPropagationNanos).contains(leftNanos), "propagation range")
        precondition((0...AcousticLimits.maxPropagationNanos).contains(rightNanos), "propagation range")
        precondition((0...AcousticLimits.maxSigmaNanos).contains(sigmaNanos), "sigma range")
        self.leftNanos = leftNanos
        self.rightNanos = rightNanos
        self.sigmaNanos = sigmaNanos
    }
}

/// Mixes the decoded channels into the one signal this speaker plays (`docs/PROTOCOL.md` §11.5). Runs with
/// the decoder on its serialized worker. A mono program passes unchanged.
public struct ChannelMixer: Sendable {
    /// Frames over which gains move to a new mix.
    static let gainRampFrames = 48_000
    private static let slotFrames = ProgramPcmFrame.framesPerSlot
    private static let leadFrames = Int(frames(ofNanos: ChannelMix.maximumDelayNanos))
    /// The slot being mixed, and everything the largest offset can still reach.
    private static let historyFrames = slotFrames + 2 * leadFrames

    public let layout: ProgramLayout
    private var history: [Int16]
    private var target: ChannelMix
    private var gainsFrom: [Double]
    private var gainRampStart = 0
    private var trajectories: [DelayTrajectory]
    private var lastSequence: Int64?
    /// Content frames since the history last started.
    private var frame = 0
    private var fadesIn = true

    public init(layout: ProgramLayout) {
        self.layout = layout
        target = layout.downmix
        gainsFrom = target.gains
        history = Array(repeating: 0, count: Self.historyFrames * layout.channelCount)
        trajectories = Self.steady(target)
    }

    /// Moves to an accepted plan's mix, without a jump once audio runs. Without a mix for this layout, the downmix.
    public mutating func retarget(_ mix: ChannelMix?) {
        let next = mix.flatMap { $0.gains.count == layout.channelCount && $0.isSafe ? $0 : nil } ?? layout.downmix
        guard next != target else { return }
        if lastSequence == nil {
            target = next
            settle()
            return
        }
        gainsFrom = target.gains.indices.map { gain($0, at: frame) }
        gainRampStart = frame
        target = next
        for channel in trajectories.indices {
            trajectories[channel].retarget(toDelayNanos: Self.wholeFrameNanos(next.delaysNanos[channel]), atNanos: Self.nanos(ofFrame: frame))
        }
    }

    /// Mixes the next slot. Without decoded or concealed audio the history starts over from silence.
    public mutating func mix(sequence: Int64, frame pcm: ProgramPcmFrame?) -> ProgramPcmFrame? {
        guard let pcm, pcm.channels == layout.channelCount else {
            reset()
            return nil
        }
        guard layout != .mono else { return pcm }
        if let lastSequence, lastSequence == .max || sequence != lastSequence + 1 { reset() }
        lastSequence = sequence
        push(pcm)

        var output = [Int16](repeating: 0, count: Self.slotFrames)
        let channels = layout.channelCount
        let newest = Self.historyFrames - Self.slotFrames
        for index in 0..<Self.slotFrames {
            let time = Self.nanos(ofFrame: frame + index)
            var sum = 0.0
            for channel in 0..<channels {
                let gain = gain(channel, at: frame + index)
                if gain == 0 { continue }
                let offset = Double(trajectories[channel].delayNanos(atNanos: time)) * 48 / 1_000_000
                let nearest = offset.rounded()
                // Settled offsets are whole frames; only a moving one reads between two.
                let position = abs(offset - nearest) < 1e-3 ? nearest : offset
                let whole = position.rounded(.down)
                let fraction = position - whole
                let at = newest + index - Self.leadFrames - Int(whole)
                let later = Double(history[at * channels + channel])
                let value = fraction == 0 ? later : later + fraction * (Double(history[(at - 1) * channels + channel]) - later)
                sum += gain * value
            }
            output[index] = Int16(max(-32_768, min(32_767, sum.rounded(.toNearestOrAwayFromZero))))
        }
        frame += Self.slotFrames
        return ProgramPcmFrame(samples: output)
    }

    private mutating func push(_ pcm: ProgramPcmFrame) {
        let channels = layout.channelCount
        let slot = Self.slotFrames * channels
        history.removeFirst(slot)
        history.append(contentsOf: repeatElement(0, count: pcm.leadingTrimFrames * channels))
        guard fadesIn, !pcm.samples.isEmpty else {
            history.append(contentsOf: pcm.samples)
            return
        }
        fadesIn = false
        let last = pcm.samples.count / channels - 1
        history.append(contentsOf: pcm.samples.indices.map { index in
            last == 0 ? 0 : Int16(Int(pcm.samples[index]) * (index / channels) / last)
        })
    }

    /// Nothing sounds yet, so the target applies at once.
    private mutating func reset() {
        lastSequence = nil
        history = Array(repeating: 0, count: history.count)
        fadesIn = true
        settle()
    }

    private mutating func settle() {
        frame = 0
        gainsFrom = target.gains
        gainRampStart = 0
        trajectories = Self.steady(target)
    }

    private func gain(_ channel: Int, at frame: Int) -> Double {
        let elapsed = frame - gainRampStart
        let (from, to) = (gainsFrom[channel], target.gains[channel])
        return elapsed >= Self.gainRampFrames ? to : from + (to - from) * Double(elapsed) / Double(Self.gainRampFrames)
    }

    private static func steady(_ mix: ChannelMix) -> [DelayTrajectory] {
        mix.delaysNanos.map { DelayTrajectory(delayNanos: wholeFrameNanos($0), atNanos: 0) }
    }

    private static func frames(ofNanos nanos: Int64) -> Int64 {
        Int64((Double(nanos) * 48 / 1_000_000).rounded())
    }

    private static func wholeFrameNanos(_ nanos: Int64) -> Int64 {
        Int64((Double(frames(ofNanos: nanos)) * 1_000_000 / 48).rounded())
    }

    private static func nanos(ofFrame frame: Int) -> Int64 { Int64(frame) * 62_500 / 3 }
}

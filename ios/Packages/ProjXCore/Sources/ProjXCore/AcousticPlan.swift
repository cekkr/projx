import Foundation

/// Why a device refuses a plan entry; the raw values are the wire codes of `docs/PROTOCOL.md` §9.5.
public enum PlanRejection: String, Sendable, CaseIterable {
    case badPlan = "bad_plan"
    case staleVersion = "stale_version"
    case outOfWindow = "out_of_window"
    case unsupportedBand = "unsupported_band"
    case unsafeGain = "unsafe_gain"
    case bandDelay = "band_delay"
    case channelMix = "channel_mix"
}

/// Ranges of spatial-alignment message fields. See `docs/PROTOCOL.md` §9.3 and §9.5.
public enum AcousticLimits {
    public static let maxObservations = 32
    public static let maxDelayMagnitudeNanos: Int64 = 60_000_000_000
    public static let maxPropagationNanos: Int64 = 10_000_000_000
    public static let maxSigmaNanos: Int64 = 1_000_000_000
    public static let maxAgeNanos: Int64 = 3_600_000_000_000
    public static let maxPeerIdLength = 64
    /// Range of a report's band levels, dB SPL (`docs/PROTOCOL.md` §9.3).
    public static let minBandLevelDb = 0.0
    public static let maxBandLevelDb = 160.0
    /// Largest integer a JSON number carries exactly (2^53 − 1).
    static let maxExactInteger: Int64 = 9_007_199_254_740_991
}

/// A lighter program a device can take instead of the full one (`docs/PROTOCOL.md` §10.7): with only
/// `bands` delivered, its delivery bound is shorter and its window starts at `minDelayNanos`.
public struct BandLimitedWindow: Sendable, Equatable {
    public let bands: [Bool]
    public let minDelayNanos: Int64

    public init(bands: [Bool], minDelayNanos: Int64) {
        precondition(bands.count == FrequencyBands.count, "one flag per band")
        precondition(bands.contains(true), "at least one band")
        precondition(minDelayNanos >= -AcousticLimits.maxDelayMagnitudeNanos, "delay within the wire range")
        self.bands = bands
        self.minDelayNanos = minDelayNanos
    }
}

/// What a device can execute: its common-delay window, its bands, and its band-delay limit.
public struct SpeakerCapabilities: Sendable, Equatable {
    /// Common delays the device can execute, relative to the content epoch (causality and buffer).
    public let minDelayNanos: Int64
    public let maxDelayNanos: Int64
    public let supportedBands: [Bool]
    public let maxBandSpreadNanos: Int64
    /// Its band-limited program, if it offers one: a subset of `supportedBands` and an earlier minimum.
    public let bandLimited: BandLimitedWindow?

    public init(
        minDelayNanos: Int64,
        maxDelayNanos: Int64,
        supportedBands: [Bool],
        maxBandSpreadNanos: Int64 = 0,
        bandLimited: BandLimitedWindow? = nil
    ) {
        precondition(
            -AcousticLimits.maxDelayMagnitudeNanos <= minDelayNanos && minDelayNanos <= maxDelayNanos
                && maxDelayNanos <= AcousticLimits.maxDelayMagnitudeNanos,
            "delay window must be ordered and within the wire range"
        )
        precondition(supportedBands.count == FrequencyBands.count, "one flag per band")
        precondition((0...BandControls.maximumSpreadNanos).contains(maxBandSpreadNanos), "band spread out of range")
        if let limited = bandLimited {
            precondition(limited.minDelayNanos < minDelayNanos, "a band-limited window starts earlier")
            precondition(zip(limited.bands, supportedBands).allSatisfy { !$0 || $1 }, "band-limited bands are supported bands")
        }
        self.minDelayNanos = minDelayNanos
        self.maxDelayNanos = maxDelayNanos
        self.supportedBands = supportedBands
        self.maxBandSpreadNanos = maxBandSpreadNanos
        self.bandLimited = bandLimited
    }
}

/// One device's entry of a session plan. See `docs/PROTOCOL.md` §9.5.
public struct SpeakerPlan: Sendable, Equatable {
    public let version: Int64
    public let delayNanos: Int64
    public let bands: BandControls
    /// What to play of a stereo or surround program (§11.3); `nil` plays the downmix.
    public let channelMix: ChannelMix?

    public init(version: Int64, delayNanos: Int64, bands: BandControls, channelMix: ChannelMix? = nil) {
        self.channelMix = channelMix
        self.version = version
        self.delayNanos = delayNanos
        self.bands = bands
    }

    /// Decodes an untrusted `acoustic.plan` message; `nil` when it is malformed (`bad_plan`).
    public static func parse(_ message: Any?) -> SpeakerPlan? {
        guard let fields = message as? [String: Any],
              let version = version(of: fields),
              let delay = integer(fields["delayNanos"]),
              delay.magnitude <= AcousticLimits.maxDelayMagnitudeNanos.magnitude,
              let gainValues = fields["bandGainDb"] as? [Any], gainValues.count == FrequencyBands.count,
              let delayValues = fields["bandDelayNanos"] as? [Any], delayValues.count == FrequencyBands.count
        else { return nil }

        var gains: [Double?] = []
        for value in gainValues {
            if value is NSNull {
                gains.append(nil)
            } else if let gain = number(value) {
                gains.append(gain)
            } else {
                return nil
            }
        }
        var delays: [Int64] = []
        for value in delayValues {
            guard let bandDelay = integer(value), bandDelay.magnitude <= AcousticLimits.maxDelayMagnitudeNanos.magnitude
            else { return nil }
            delays.append(bandDelay)
        }
        var mix: ChannelMix?
        if fields["channelGain"] != nil || fields["channelDelayNanos"] != nil {
            mix = parseChannelMix(gains: fields["channelGain"], delays: fields["channelDelayNanos"])
            guard mix != nil else { return nil }
        }
        return SpeakerPlan(
            version: version, delayNanos: delay, bands: BandControls(gainsDb: gains, delaysNanos: delays), channelMix: mix
        )
    }

    private static func parseChannelMix(gains: Any?, delays: Any?) -> ChannelMix? {
        guard let gains = gains as? [Any], let delays = delays as? [Any], gains.count == delays.count,
              gains.count == ProgramLayout.stereo.channelCount || gains.count == ProgramLayout.surround.channelCount
        else { return nil }
        let gainValues = gains.compactMap(number)
        let delayValues = delays.compactMap(integer).filter { $0.magnitude <= AcousticLimits.maxDelayMagnitudeNanos.magnitude }
        guard gainValues.count == gains.count, delayValues.count == delays.count else { return nil }
        return ChannelMix(gains: gainValues, delaysNanos: delayValues)
    }

    /// The plan version of a message, if readable, so even a malformed plan can be acknowledged.
    static func version(of fields: [String: Any]) -> Int64? {
        guard let version = integer(fields["version"]), version >= 1 else { return nil }
        return version
    }

    /// A JSON integer that a double represents exactly. Booleans (`NSNumber` in Foundation) are not numbers.
    static func integer(_ value: Any?) -> Int64? {
        guard let double = number(value), double == double.rounded(),
              double.magnitude <= Double(AcousticLimits.maxExactInteger)
        else { return nil }
        return Int64(double)
    }

    static func number(_ value: Any?) -> Double? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        let double = number.doubleValue
        return double.isFinite ? double : nil
    }
}

/// A device's answer to a plan entry.
public struct PlanAck: Sendable, Equatable {
    public let version: Int64
    /// `nil` when the plan was accepted.
    public let rejection: PlanRejection?

    public init(version: Int64, rejection: PlanRejection?) {
        self.version = version
        self.rejection = rejection
    }

    public var accepted: Bool {
        rejection == nil
    }

    /// The `acoustic.ack` message, without `v`, which `SpeakerSession` adds.
    public var message: [String: Any] {
        var message: [String: Any] = ["type": "acoustic.ack", "version": version, "accepted": accepted]
        if let rejection { message["reason"] = rejection.rawValue }
        return message
    }
}

/// The device side of `docs/PROTOCOL.md` §9.5: a plan proposes, the device verifies before executing.
public enum PlanAcceptance {
    /// The first check a well-formed plan fails on this device, or `nil` to accept it.
    public static func evaluate(_ plan: SpeakerPlan, currentVersion: Int64, capabilities: SpeakerCapabilities) -> PlanRejection? {
        if plan.version <= currentVersion { return .staleVersion }
        if plan.delayNanos > capabilities.maxDelayNanos
            || (plan.delayNanos < capabilities.minDelayNanos && !fitsBandLimited(plan, capabilities)) {
            return .outOfWindow
        }
        if let violation = plan.bands.violation(
            supportedBands: capabilities.supportedBands,
            maxSpreadNanos: capabilities.maxBandSpreadNanos
        ) { return violation }
        return plan.channelMix.map(\.isSafe) == false ? .channelMix : nil
    }

    /// A plan earlier than the full window fits the band-limited one: at or after its minimum, with every
    /// band outside its bands muted (that program does not carry them).
    static func fitsBandLimited(_ plan: SpeakerPlan, _ capabilities: SpeakerCapabilities) -> Bool {
        guard let limited = capabilities.bandLimited, plan.delayNanos >= limited.minDelayNanos else { return false }
        return zip(limited.bands, plan.bands.gainsDb).allSatisfy { band, gain in band || gain == nil }
    }

    /// Handles an untrusted `acoustic.plan` message: the plan to execute when accepted, and the
    /// acknowledgement to send (`nil` when not even its version is readable).
    public static func decide(
        _ message: Any?,
        currentVersion: Int64,
        capabilities: SpeakerCapabilities
    ) -> (accepted: SpeakerPlan?, ack: PlanAck?) {
        guard let plan = SpeakerPlan.parse(message) else {
            let version = (message as? [String: Any]).flatMap(SpeakerPlan.version(of:))
            return (nil, version.map { PlanAck(version: $0, rejection: .badPlan) })
        }
        let rejection = evaluate(plan, currentVersion: currentVersion, capabilities: capabilities)
        return (rejection == nil ? plan : nil, PlanAck(version: plan.version, rejection: rejection))
    }
}

/// The first reliable arrival of `peerId`'s probe at this device's microphone, in one band, as a
/// propagation time after clock and latency compensation. See `docs/PROTOCOL.md` §9.3.
public struct ArrivalObservation: Sendable, Equatable {
    public let peerId: String
    public let band: Int
    public let propagationNanos: Int64
    /// One standard deviation.
    public let sigmaNanos: Int64
    /// Time since the measurement, on this device's clock.
    public let ageNanos: Int64
    /// Acoustic relevance and listening priority, 0 to 1.
    public let relevance: Double

    public init(peerId: String, band: Int, propagationNanos: Int64, sigmaNanos: Int64, ageNanos: Int64, relevance: Double) {
        precondition(!peerId.isEmpty && peerId.count <= AcousticLimits.maxPeerIdLength, "peer id length")
        precondition((0..<FrequencyBands.count).contains(band), "band index")
        precondition((0...AcousticLimits.maxPropagationNanos).contains(propagationNanos), "propagation range")
        precondition((0...AcousticLimits.maxSigmaNanos).contains(sigmaNanos), "sigma range")
        precondition((0...AcousticLimits.maxAgeNanos).contains(ageNanos), "age range")
        precondition(relevance >= 0 && relevance <= 1, "relevance range")
        self.peerId = peerId
        self.band = band
        self.propagationNanos = propagationNanos
        self.sigmaNanos = sigmaNanos
        self.ageNanos = ageNanos
        self.relevance = relevance
    }
}

/// A device's derived timing measurements and capabilities for the planner. Carries no audio,
/// coordinates, or maps. See `docs/PROTOCOL.md` §9.3.
public struct AcousticReport: Sendable, Equatable {
    public let capabilities: SpeakerCapabilities
    public let observations: [ArrivalObservation]
    /// The device listened for the host's program at its microphone and found it under its noise: the
    /// host is inaudible here, not merely unmeasured, so the planner may relay it (P2P §57.2). Sent only
    /// when true.
    public let hostInaudible: Bool
    /// Per band, the level (dB SPL) at this device's listening point of the loudest contributor it
    /// observed there (the level its observations' relevance is relative to), for the program at an equal
    /// level in every band, at the members' set volumes and neutral band gains; `nil` where it observed
    /// nothing. Lets the planner regulate levels per band (`docs/PROTOCOL.md` §9.4 step 10). Sent only when
    /// given.
    public let bandLevelDb: [Double?]?
    /// Arrivals from the two sides of the stage (§11.2). Sent only when given; it says this device can play
    /// a channel mix.
    public let hostSides: HostSides?

    public init(
        capabilities: SpeakerCapabilities,
        observations: [ArrivalObservation],
        hostInaudible: Bool = false,
        bandLevelDb: [Double?]? = nil,
        hostSides: HostSides? = nil
    ) {
        precondition(observations.count <= AcousticLimits.maxObservations, "too many observations")
        precondition(
            Set(observations.map { "\($0.band):\($0.peerId)" }).count == observations.count,
            "at most one observation per peer and band"
        )
        if let levels = bandLevelDb {
            precondition(levels.count == FrequencyBands.count, "one level per band")
            precondition(
                levels.allSatisfy { level in
                    level.map { $0 >= AcousticLimits.minBandLevelDb && $0 <= AcousticLimits.maxBandLevelDb } ?? true
                },
                "band level range"
            )
        }
        self.capabilities = capabilities
        self.observations = observations
        self.hostInaudible = hostInaudible
        self.bandLevelDb = bandLevelDb
        self.hostSides = hostSides
    }

    /// The `acoustic.report` message, without `v`, which `SpeakerSession` adds.
    public var message: [String: Any] {
        var message = body
        if hostInaudible {
            message["hostInaudible"] = true
        }
        if let levels = bandLevelDb {
            message["bandLevelDb"] = levels.map { level -> Any in level ?? NSNull() }
        }
        if let limited = capabilities.bandLimited {
            message["bandLimited"] = ["bands": limited.bands, "minNanos": limited.minDelayNanos] as [String: Any]
        }
        if let sides = hostSides {
            message["hostSides"] = [
                "leftNanos": sides.leftNanos, "rightNanos": sides.rightNanos, "sigmaNanos": sides.sigmaNanos,
            ]
        }
        return message
    }

    private var body: [String: Any] {
        [
            "type": "acoustic.report",
            "delayWindow": ["minNanos": capabilities.minDelayNanos, "maxNanos": capabilities.maxDelayNanos],
            "bands": capabilities.supportedBands,
            "maxBandSpreadNanos": capabilities.maxBandSpreadNanos,
            "observations": observations.map { observation -> [String: Any] in
                [
                    "peerId": observation.peerId,
                    "band": observation.band,
                    "propagationNanos": observation.propagationNanos,
                    "sigmaNanos": observation.sigmaNanos,
                    "ageNanos": observation.ageNanos,
                    "relevance": observation.relevance,
                ]
            },
        ]
    }
}

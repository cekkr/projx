import Foundation
import Testing
@testable import ProjXCore

/// The whole path from datagrams to hardware frames (`docs/PROTOCOL.md` §4.1), on a simulated output whose
/// clock drifts. `ProgramPlayerTest.kt` mirrors these cases.
struct ProgramPlayerTests {
    @Test func meetsTheAppointmentsThroughClockDriftWithoutASeam() throws {
        for drift in [-150e-6, 90e-6] {
            var rig = try Rig(drift: drift)
            rig.player.follow(plan(delay: 80_000_000))
            try rig.run(slots: 1_000)
            #expect(rig.writes.count > 980 && rig.seams == 0)
            // An unknown drift moves a critically damped loop by drift / (0.8 e) before it is learned.
            #expect(rig.worstErrorMicros(from: 0.3, to: 3, delay: { _ in 80 }) < abs(drift) * 1e6 / (0.8 * M_E) + 5)
            #expect(rig.worstErrorMicros(from: 8, to: 9.8, delay: { _ in 80 }) < 5)
        }
    }

    /// 1,294 ppm is a Mac's converter. A clock step used to hold the loop at its limit, below the rate it needed.
    @Test func staysInStepOnAFarOffConverterWhenTheClockMoves() throws {
        for drift in [-1_900e-6, 1_294e-6] {
            var rig = try Rig(drift: drift)
            rig.player.follow(plan(delay: 80_000_000))
            try rig.run(slots: 50)
            rig.clockErrorNanos = drift < 0 ? 800_000 : -800_000
            try rig.run(slots: 1_150)
            #expect(rig.seams == 0)
            #expect(rig.worstErrorMicros(from: 9, to: 11.5, delay: { _ in drift < 0 ? 80.8 : 79.2 }) < 20)
        }
    }

    @Test func movesToANewDelayAlongTheRamp() throws {
        var rig = try Rig(drift: 40e-6)
        rig.player.follow(plan(delay: 80_000_000))
        try rig.run(slots: 500)
        rig.player.follow(plan(version: 2, delay: 83_000_000))
        let start = Double(rig.lastSlot) / 100 - Double(BandEqualizer.latencyNanos) / 1e9
        try rig.run(slots: 800)
        #expect(rig.seams == 0)
        #expect(rig.worstErrorMicros(from: 11.8, to: 12.8, delay: { _ in 83 }) < 5)
        #expect(rig.worstErrorMicros(from: 4.5, to: 12.8, delay: { time in
            // The ramp runs on the PA's timeline, one delay earlier than it is heard, and takes 5.886 s for 3 ms.
            let v = min(1, max(0, (time - 0.0815 - start) / 5.886))
            return 80 + 3 * v * v * v * (10 + v * (-15 + 6 * v))
        }) < 12)
    }

    @Test func correctsAClockStepSmoothlyAndAWrongClockInSilence() throws {
        var rig = try Rig(drift: 0)
        rig.player.follow(plan(delay: 80_000_000))
        try rig.run(slots: 400)
        rig.clockErrorNanos = 1_000_000
        try rig.run(slots: 800)
        #expect(rig.seams == 0)
        #expect(rig.worstErrorMicros(from: 10, to: 11.5, delay: { _ in 81 }) < 45)
        rig.clockErrorNanos = 9_000_000
        try rig.run(slots: 100)
        #expect(rig.worstErrorMicros(from: 12.3, to: 12.8, delay: { _ in 89 }) < 60)
        #expect(rig.largestStep < 0.2, "fades hide the jump")
        #expect(rig.seams == 1, "8 ms of silence")
    }

    @Test func concealsShortGapsAndFadesLongOnesOnTheSameTimeline() throws {
        var rig = try Rig(drift: 60e-6)
        rig.player.follow(plan(delay: 80_000_000))
        rig.lost = [300, 301, 500, 501, 502, 503, 504, 505]
        try rig.run(slots: 900)
        #expect(rig.seams == 0)
        #expect(rig.level(at: 3.09) > 0.6, "two concealed slots")
        #expect(rig.level(at: 5.125) < 0.01, "silent after the fade")
        #expect(rig.worstErrorMicros(from: 5.4, to: 8.5, delay: { _ in 80 }) < 25)
        #expect(rig.largestStep < 0.2)
    }

    @Test func startsLateJoinersAndSpeakersWithoutAPlanAtTheNewestSlots() throws {
        var rig = try Rig(drift: 0)
        try rig.run(slots: 700)
        #expect(rig.writes.isEmpty)
        rig.player.follow(plan(delay: 400_000_000))
        try rig.run(slots: 300)
        #expect(rig.seams == 0 && !rig.writes.isEmpty)
        #expect(rig.worstErrorMicros(from: 7.5, to: 9.5, delay: { _ in 400 }) < 60)
        // Losing the plan clears the output, and the next one starts at its own delay at once.
        rig.player.follow(nil)
        rig.restartOutput()
        try rig.run(slots: 50)
        rig.player.follow(plan(version: 3, delay: 100_000_000))
        try rig.run(slots: 300)
        #expect(rig.worstErrorMicros(from: 11.5, to: 13, delay: { _ in 100 }) < 60)
    }

    @Test func recoversFromAnOutputThatRanAhead() throws {
        var rig = try Rig(drift: 0)
        rig.player.follow(plan(delay: 80_000_000))
        try rig.run(slots: 300)
        rig.stallNanos = 200_000_000
        try rig.run(slots: 300)
        #expect(rig.seams == 1)
        #expect(rig.worstErrorMicros(from: 3.8, to: 5.8, delay: { _ in 80 }) < 60)
    }

    @Test func appliesTheBandGainsAndNeverExceedsTheProgram() throws {
        var rig = try Rig(drift: 0)
        rig.player.follow(plan(delay: 80_000_000, gains: [0, 0, 0, -12, 0, nil]))
        try rig.run(slots: 300)
        #expect(abs(rig.level(at: 2) - 0.255) < 0.02)
        rig.player.follow(plan(version: 2, delay: 80_000_000, gains: [0, 0, 0, 0, 0, 0]))
        try rig.run(slots: 300)
        #expect(abs(rig.level(at: 5.5) - 0.98) < 0.02)
        #expect(rig.writes.allSatisfy { $0.samples.allSatisfy { abs(Int($0)) <= 16_500 } })
    }

    @Test func reportsItsLatencyAndIgnoresImpossibleInstants() throws {
        var rig = try Rig(drift: 0)
        for presentation in [Int64.max, .min, 1 << 62] {
            let accepted = rig.player.offer(Rig.datagram(0, presentation: presentation), arrivalLocalNanos: 0, clockAtReceipt: nil)
            #expect(!accepted)
        }
        try rig.run(slots: 100)
        _ = rig.player.finalizeDueDeliverySlots(nowLocalNanos: .max) { _ in 0 }
        let own = rig.player.minimumDelayNanos(outputLatencyNanos: 10_000_000, decodeNanos: 1_000_000, paOutputLatencyNanos: 0)
        let receiver = rig.player.receiver.deliveryBound()
            .minimumDelayNanos(outputLatencyNanos: 10_000_000, decodeNanos: 1_000_000, paOutputLatencyNanos: 0)
        #expect(own == min(DeliveryWindowEstimator.maxDelayNanos, receiver + BandEqualizer.latencyNanos + ProgramRenderer.reachNanos))
        #expect(rig.player.minimumDelayNanos(outputLatencyNanos: 0, decodeNanos: .max, paOutputLatencyNanos: 0) == 3_000_000_000)
    }

    @Test func keepsAPlanThatNearlyAllFramesStillMeet() throws {
        var rig = try Rig(drift: 0)
        try rig.run(slots: 100)
        _ = rig.player.finalizeDueDeliverySlots(nowLocalNanos: .max) { $0 < 90 ? .max : nil }
        let minimum = rig.player.minimumDelayNanos(outputLatencyNanos: 10_000_000, decodeNanos: 1_000_000, paOutputLatencyNanos: 0)
        // The minimum holds 20 ms of margin, so a plan just under it is still met. One far under it is not.
        for (delay, reported) in [(minimum - 15_000_000, minimum - 15_000_000), (0, minimum), (minimum + 5_000_000, minimum)] {
            rig.player.follow(plan(delay: delay))
            #expect(rig.player.minimumDelayNanos(outputLatencyNanos: 10_000_000, decodeNanos: 1_000_000, paOutputLatencyNanos: 0) == reported)
        }
    }

    @Test func leavesTheFirstSecondOutOfTheDeliveryWindow() throws {
        var rig = try Rig(drift: 0)
        // An app that is still starting reads its first frames late.
        rig.stallNanos = 300_000_000
        try rig.run(slots: 250)
        for judged: Int64 in [60, 120, 180] {
            _ = rig.player.finalizeDueDeliverySlots(nowLocalNanos: .max) { $0 < judged ? .max : nil }
            #expect(rig.player.measuredDelivery == nil)
        }
        _ = rig.player.finalizeDueDeliverySlots(nowLocalNanos: .max) { $0 < 240 ? .max : nil }
        let delivery = try #require(rig.player.measuredDelivery)
        #expect(delivery.missingFrameCount == 0)
        #expect(try #require(delivery.availabilityNanos) <= 30_000_000)
    }

    @Test func measuresTheOutputLatencyFromTheWritableFrame() throws {
        let clock = try #require(OutputClock(
            earlier: OutputClockAnchor(framePosition: 0, localNanos: 0),
            latest: OutputClockAnchor(framePosition: 48_000, localNanos: 1_000_000_000), maxExtrapolationNanos: 1_000_000_000
        ))
        let output = ProgramOutputState(clock: clock, earliestWritableFrame: 52_800, acousticLatencyNanos: 7_000_000)
        #expect(output.latencyNanos(atLocalNanos: 1_010_000_000) == 97_000_000)
        #expect(output.latencyNanos(atLocalNanos: 1_500_000_000) == 7_000_000, "never negative")
        #expect(output.latencyNanos(atLocalNanos: 2_000_000_001) == nil)
    }

    private func plan(version: Int64 = 1, delay: Int64, gains: [Double?] = [0, 0, 0, 0, 0, 0]) -> SpeakerPlan {
        SpeakerPlan(version: version, delayNanos: delay, bands: BandControls(gainsDb: gains, delaysNanos: BandControls.zeroResiduals))
    }
}

/// A 1,260 Hz program, a network that delivers each slot 25 ms after capture, and an output whose converter runs
/// `drift` fast. Times are seconds of program on the reference clock; the local clock is 1 s behind it.
private struct Rig {
    static let tone = 1_260.0
    static let offset: Int64 = 1_000_000_000
    static let origin: Int64 = 5_000_000_000
    static let acoustic: Int64 = 4_000_000
    static let wake: Int64 = 5_000_000

    var player: ProgramPlayer
    let drift: Double
    var lost: Set<Int64> = []
    var clockErrorNanos: Int64 = 0
    var stallNanos: Int64 = 0
    private(set) var writes: [ProgramPcmWrite] = []
    private(set) var lastSlot: Int64 = 0
    private var tracker = OutputClockTracker()
    private var queue: ProgramPcmQueue
    private var timelineStart: Int64
    private var sent: Int64 = 0
    private var now: Int64

    init(drift: Double) throws {
        let opusHead = "4f707573486561640101000080bb0000000000"
        let stream = try #require(ProgramStream.parse(["epoch": 7, "firstSequence": "0", "opusHead": opusHead]))
        player = try #require(ProgramPlayer.start(stream: stream, firstSequence: 0))
        queue = try #require(ProgramPcmQueue(startingAt: 0, capacityFrames: ProgramPcmQueue.maxFrames))
        self.drift = drift
        now = Self.origin - Self.offset
        timelineStart = now - 300_000_000
    }

    static func datagram(_ sequence: Int64, presentation: Int64) -> Data {
        var data = Data([0x50, 0x58, 0x41, 1])
        withUnsafeBytes(of: UInt32(7).bigEndian) { data.append(contentsOf: $0) }
        for value in [sequence, presentation &- 5_000_000, presentation] {
            withUnsafeBytes(of: value.bigEndian) { data.append(contentsOf: $0) }
        }
        return data + Data([0xf0, 1])
    }

    private func frame(atLocal nanos: Int64) -> Int64 {
        Int64((Double(nanos - timelineStart) * 48 / 1e6 * (1 + drift)).rounded(.down))
    }

    mutating func restartOutput() {
        player.resetOutput()
        tracker = OutputClockTracker()
        timelineStart = now
        writes = []
        queue = ProgramPcmQueue(startingAt: 0, capacityFrames: ProgramPcmQueue.maxFrames)!
    }

    mutating func run(slots: Int64) throws {
        let end = sent + slots
        while sent < end {
            now += Self.wake + stallNanos
            stallNanos = 0
            // The PA presents a slot 5 ms after its capture; its datagram arrives 20 ms later.
            while Self.origin + sent * 10_000_000 + 20_000_000 <= now + Self.offset, sent < end {
                if !lost.contains(sent) {
                    _ = player.offer(Self.datagram(sent, presentation: Self.origin + sent * 10_000_000), arrivalLocalNanos: now, clockAtReceipt: clock)
                }
                sent += 1
            }
            let presented = frame(atLocal: now)
            let observed = tracker.observe(OutputClockAnchor(framePosition: presented, localNanos: Int64(local(presented).rounded())))
            #expect(observed)
            guard let mapping = tracker.clock else { continue }
            queue.discard(beforeFrame: presented + 480)
            let output = ProgramOutputState(clock: mapping, earliestWritableFrame: presented + 480, acousticLatencyNanos: Self.acoustic)
            while let slot = player.nextSlot(clock: clock, output: output, localNowNanos: now) {
                lastSlot = slot.sequence
                let pcm = ProgramPcmFrame(samples: (0..<480).map { Self.sample(Double(slot.sequence * 480 + $0)) })
                let decode = slot.packet == nil ? ProgramOpusDecode(decoded: nil, concealment: pcm) : ProgramOpusDecode(decoded: pcm, concealment: nil)
                let finished = player.finish(slot, decode, clock: clock, output: output, localNowNanos: now)
                let decision = try #require(finished)
                #expect(!decision.clearQueuedAudio)
                if let write = decision.write {
                    let queued = queue.offer(write)
                    #expect(queued)
                    writes.append(write)
                }
            }
        }
    }

    private var clock: ClockEstimate { ClockEstimate(offsetNanos: Self.offset - clockErrorNanos, uncertaintyNanos: 0) }

    private static func sample(_ frame: Double) -> Int16 { Int16((16_384 * sin(2 * .pi * tone * frame / 48_000)).rounded()) }

    /// Writes that do not continue the one before.
    var seams: Int { zip(writes, writes.dropFirst()).filter { $0.startFrame + Int64($0.samples.count) != $1.startFrame }.count }

    /// Program seconds heard at an output frame, without any compensation delay.
    private func heard(_ frame: Int64) -> Double {
        (local(frame) + Double(Self.offset + Self.acoustic - Self.origin)) / 1e9
    }

    private func local(_ frame: Int64) -> Double { Double(timelineStart) + Double(frame) / (0.048 * (1 + drift)) * 1_000 }

    /// Complex amplitude of the tone against its appointment, over 50 ms windows. `delay` is in milliseconds.
    private func windows(from: Double, to: Double, delay: (Double) -> Double) -> [(re: Double, im: Double)] {
        var result: [Int: (Double, Double, Int)] = [:]
        for write in writes {
            let start = heard(write.startFrame)
            guard start > from, start < to else { continue }
            let key = Int(start * 20)
            var sum = result[key] ?? (0, 0, 0)
            for (index, sample) in write.samples.enumerated() {
                let time = heard(write.startFrame + Int64(index))
                let angle = 2 * Double.pi * Self.tone * (time - delay(time) / 1_000)
                sum = (sum.0 + Double(sample) * sin(angle), sum.1 + Double(sample) * cos(angle), sum.2 + 1)
            }
            result[key] = sum
        }
        return result.values.filter { $0.2 > 2_000 }.map { (2 * $0.0 / 16_384 / Double($0.2), 2 * $0.1 / 16_384 / Double($0.2)) }
    }

    func worstErrorMicros(from: Double, to: Double, delay: (Double) -> Double) -> Double {
        let measured = windows(from: from, to: to, delay: delay)
        #expect(measured.count > 5)
        return measured.map { abs(atan2($0.im, $0.re)) / (2 * .pi * Self.tone) * 1e6 }.max() ?? .infinity
    }

    /// RMS around a program time, relative to the program's own.
    func level(at time: Double) -> Double {
        var sum = 0.0, count = 0.0
        for write in writes where abs(heard(write.startFrame) - time) < 0.02 {
            for (index, sample) in write.samples.enumerated() where abs(heard(write.startFrame + Int64(index)) - time) < 0.005 {
                sum += Double(sample) * Double(sample)
                count += 1
            }
        }
        return count == 0 ? 0 : (2 * sum / count).squareRoot() / 16_384
    }

    /// The largest step between neighbouring output frames, relative to full program amplitude.
    var largestStep: Double {
        var worst = 0, last: Int?
        for (write, next) in zip(writes, writes.dropFirst()) {
            for sample in write.samples {
                if let last { worst = max(worst, abs(Int(sample) - last)) }
                last = Int(sample)
            }
            if write.startFrame + Int64(write.samples.count) != next.startFrame { last = 0 }
        }
        return Double(worst) / 16_384
    }
}

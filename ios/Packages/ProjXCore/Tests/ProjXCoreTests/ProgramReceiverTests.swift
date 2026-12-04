import Foundation
import Testing
@testable import ProjXCore

struct ProgramReceiverTests {
    private let clock = ClockEstimate(offsetNanos: 1_000_000_000, uncertaintyNanos: 0)
    /// The shared trace uses a zero pre-skip; `codecDelayMovesTheDeadlineAndTheWindow` covers Chromium's 312.
    private let opusHead = "4f707573486561640101000080bb0000000000"

    @Test func sharedProgramReceiverTrace() throws {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let vectors = try String(contentsOf: repo.appending(path: "docs/program-receiver-vectors.tsv"), encoding: .utf8)
        let actions: [Substring: PlaybackGapAction] = [
            "play": .play, "conceal": .conceal, "fade_out": .fadeOut, "silence": .silence, "fade_in": .fadeIn,
        ]
        let receiptClocks: [Substring: ClockEstimate] = [
            "clock": clock, "bad_clock": ClockEstimate(offsetNanos: 900_000_000, uncertaintyNanos: 0),
        ]
        var receiver = try #require(ProgramReceiver.start(stream: stream(epoch: 7), firstSequence: 100))
        for line in vectors.split(whereSeparator: \.isNewline).dropFirst() {
            let fields = line.split(separator: "\t")
            let sequence = try #require(Int64(fields[1]))
            let context = Comment(rawValue: String(line))
            switch fields[0] {
            case "offer":
                let epoch = try #require(UInt32(fields[2]))
                let time = try #require(Int64(fields[3]))
                let accepted = receiver.offer(datagram(epoch, sequence), arrivalLocalNanos: time,
                                              clockAtReceipt: receiptClocks[fields[4]])
                #expect(accepted == (fields[5] == "accepted"), context)
            case "decode":
                let pending = receiver.beginDecode()
                let slot = try #require(pending)
                #expect(slot.sequence == sequence, context)
                let time = try #require(Int64(fields[3]))
                let decision = receiver.finishDecode(
                    slot, decoded: fields[4] != "decoder_error", clock: fields[4] == "no_clock" ? nil : clock,
                    playableDelayNanos: fields[4] == "no_plan" ? nil : 20_000_000,
                    outputLatencyNanos: 10_000_000, earliestSubmitNanos: time
                )
                let resolved = try #require(decision)
                #expect(resolved.action == actions[fields[5]], context)
                #expect(resolved.submitTimeNanos == Int64(fields[6]), context)
            case "finalize":
                #expect(receiver.nextDeliverySequence == sequence, context)
                let finalized = receiver.finalizeDeliverySlot(sequence: sequence)
                #expect(finalized == (fields[5] == "finalized"), context)
            case "bound":
                #expect(receiver.nextDeliverySequence == sequence, context)
                let bound = receiver.deliveryBound()
                #expect("\(bound.frameCount)/\(bound.missingFrameCount)" == fields[4], context)
                #expect(bound.availabilityNanos == Int64(fields[3]), context)
            default:
                Issue.record("Unknown receiver operation: \(line)")
            }
        }
    }

    @Test func finalizesDueSlotsInOrderUsingReceiptTimes() throws {
        var receiver = try #require(ProgramReceiver.start(stream: stream(epoch: 7), firstSequence: 100))
        let deadline: Int64 = 2_100_000_000
        let deadlines: [Int64: Int64] = [100: deadline, 101: deadline + 10, 102: deadline + 20]
        let early = receiver.finalizeDueDeliverySlots(nowLocalNanos: deadline - 1) { deadlines[$0] }
        let original = receiver.offer(datagram(7, 100), arrivalLocalNanos: deadline, clockAtReceipt: clock)
        let onTime = receiver.finalizeDueDeliverySlots(nowLocalNanos: deadline) { deadlines[$0] }
        #expect(early == 0 && original && onTime == 1)
        #expect(receiver.deliveryBound().availabilityNanos == 100_000_000)

        let late = receiver.offer(datagram(7, 102), arrivalLocalNanos: deadline + 21, clockAtReceipt: clock)
        let drained = receiver.finalizeDueDeliverySlots(nowLocalNanos: deadline + 100) { deadlines[$0] }
        let repeated = receiver.finalizeDueDeliverySlots(nowLocalNanos: deadline + 100) { deadlines[$0] }
        #expect(late && drained == 2 && repeated == 0)
        #expect(receiver.nextDeliverySequence == 103)
        #expect(receiver.deliveryBound().frameCount == 3)
        #expect(receiver.deliveryBound().missingFrameCount == 2)
    }

    @Test func holdsUnmeasurableSlotsAndBoundsCatchup() throws {
        var receiver = try #require(ProgramReceiver.start(stream: stream(epoch: 7), firstSequence: 100))
        let deadline: Int64 = 2_100_000_000
        let unmeasurable = receiver.offer(datagram(7, 100), arrivalLocalNanos: deadline - 1, clockAtReceipt: nil)
        let afterDeadline = receiver.offer(datagram(7, 100), arrivalLocalNanos: deadline + 1, clockAtReceipt: clock)
        let blocked = receiver.finalizeDueDeliverySlots(nowLocalNanos: deadline + 1) { _ in deadline }
        #expect(unmeasurable && afterDeadline && blocked == 0)
        #expect(receiver.nextDeliverySequence == 100)

        let restarted = receiver.restartDelivery(startingAt: 101)
        let drained = receiver.finalizeDueDeliverySlots(nowLocalNanos: deadline + 1) { _ in deadline }
        #expect(restarted && drained == 300)
        #expect(receiver.nextDeliverySequence == 401)
        #expect(receiver.deliveryBound().missingFrameCount == 300)
        let playback = receiver.beginDecode()
        #expect(playback?.packet?.sequence == 100)
    }

    @Test func restartsDeliveryWithoutRewindingPlayback() throws {
        var receiver = try #require(ProgramReceiver.start(stream: stream(epoch: 7), firstSequence: 100))
        let original = receiver.offer(datagram(7, 100, payload: 0x11), arrivalLocalNanos: 2_030_000_000, clockAtReceipt: clock)
        let duplicate = receiver.offer(datagram(7, 100, payload: 0x22), arrivalLocalNanos: 2_031_000_000, clockAtReceipt: clock)
        let outOfOrder = receiver.finalizeDeliverySlot(sequence: 101)
        let finalized = receiver.finalizeDeliverySlot(sequence: 100)
        let retried = receiver.finalizeDeliverySlot(sequence: 100)
        #expect(original && !duplicate && finalized && !outOfOrder && !retried)
        #expect(receiver.deliveryBound().availabilityNanos == 30_000_000)
        let withOldClock = receiver.offer(datagram(7, 101), arrivalLocalNanos: 2_040_000_000, clockAtReceipt: clock)
        #expect(withOldClock)
        let rewound = receiver.restartDelivery(startingAt: 100)
        let restarted = receiver.restartDelivery(startingAt: 101)
        #expect(!rewound && restarted)
        #expect(receiver.deliveryBound().frameCount == 0)
        let upgraded = receiver.offer(datagram(7, 101), arrivalLocalNanos: 2_050_000_000,
                                      clockAtReceipt: ClockEstimate(offsetNanos: 1_012_000_000, uncertaintyNanos: 0))
        let measured = receiver.finalizeDeliverySlot(sequence: 101)
        #expect(upgraded && measured)
        #expect(receiver.deliveryBound().availabilityNanos == 52_000_000)

        let pending = receiver.beginDecode()
        let slot = try #require(pending)
        #expect(slot.sequence == 100)
        #expect(slot.packet?.payload == Data([0x11]))
        let blocked = receiver.beginDecode()
        #expect(blocked == nil)
    }

    @Test func rejectsStaleDecodeCompletionsAndEndsAtSequenceLimit() throws {
        let stream = try stream(epoch: 7, firstSequence: .max)
        #expect(ProgramReceiver.start(stream: stream, firstSequence: .max - 1) == nil)
        var previous = try #require(ProgramReceiver.start(stream: stream, firstSequence: .max))
        var receiver = try #require(ProgramReceiver.start(stream: stream, firstSequence: .max))
        let pending = previous.beginDecode()
        let oldSlot = try #require(pending)
        let offered = receiver.offer(datagram(7, .max, capture: 3_000_000_000), arrivalLocalNanos: 2_030_000_000, clockAtReceipt: clock)
        #expect(offered)
        let current = receiver.beginDecode()
        let slot = try #require(current)
        let discarded = finish(&receiver, oldSlot)
        let accepted = finish(&receiver, slot)
        let duplicate = finish(&receiver, slot)
        #expect(discarded == nil && duplicate == nil)
        #expect(accepted?.action == .fadeIn)
        let exhausted = receiver.beginDecode()
        let finalized = receiver.finalizeDueDeliverySlots(nowLocalNanos: .max) { _ in .max }
        let overrun = receiver.finalizeDueDeliverySlots(nowLocalNanos: .max) { _ in .max }
        #expect(exhausted == nil && finalized == 1 && overrun == 0)
        #expect(receiver.nextDeliverySequence == nil)
    }

    @Test func codecDelayMovesTheDeadlineAndTheWindow() throws {
        let delayed = try #require(ProgramStream.parse(
            ["epoch": 7, "firstSequence": "98", "opusHead": "4f707573486561640101380180bb0000000000"]
        ))
        #expect(delayed.codecDelayNanos == 6_500_000)
        var receiver = try #require(ProgramReceiver.start(stream: delayed, firstSequence: 100))
        for sequence: Int64 in 100...101 {
            let offered = receiver.offer(datagram(7, sequence), arrivalLocalNanos: 2_030_000_000 + (sequence - 100) * 10_000_000,
                                         clockAtReceipt: clock)
            #expect(offered)
        }
        // Without a codec delay slot 100 would be due at 2.11 s; its decoded audio starts 6.5 ms earlier.
        let pendingFirst = receiver.beginDecode()
        let first = try #require(pendingFirst)
        let onTime = receiver.finishDecode(first, decoded: true, clock: clock, playableDelayNanos: 20_000_000,
                                           outputLatencyNanos: 10_000_000, earliestSubmitNanos: 2_103_500_000)
        #expect(onTime == ProgramPlaybackDecision(action: .fadeIn, submitTimeNanos: 2_103_500_000))
        let pendingSecond = receiver.beginDecode()
        let second = try #require(pendingSecond)
        let late = receiver.finishDecode(second, decoded: true, clock: clock, playableDelayNanos: 20_000_000,
                                         outputLatencyNanos: 10_000_000, earliestSubmitNanos: 2_113_500_001)
        #expect(late == ProgramPlaybackDecision(action: .conceal, submitTimeNanos: nil))

        let finalizedFirst = receiver.finalizeDeliverySlot(sequence: 100)
        let finalizedSecond = receiver.finalizeDeliverySlot(sequence: 101)
        #expect(finalizedFirst && finalizedSecond)
        #expect(receiver.deliveryBound().availabilityNanos == 30_000_000)
        // 30 ms availability + 20 ms margin + 10 ms output + (2 ms decode + 6.5 ms codec) − 5 ms PA.
        #expect(receiver.minimumDelayNanos(outputLatencyNanos: 10_000_000, decodeNanos: 2_000_000,
                                           paOutputLatencyNanos: 5_000_000) == 63_500_000)
        #expect(receiver.minimumDelayNanos(outputLatencyNanos: 10_000_000, decodeNanos: -1,
                                           paOutputLatencyNanos: 5_000_000) == DeliveryWindowEstimator.maxDelayNanos)
        #expect(receiver.minimumDelayNanos(outputLatencyNanos: 10_000_000, decodeNanos: .max,
                                           paOutputLatencyNanos: 5_000_000) == DeliveryWindowEstimator.maxDelayNanos)
    }

    @Test func codecDelayNeverWrapsAnEarlyPresentation() throws {
        let delayed = try #require(ProgramStream.parse(
            ["epoch": 7, "firstSequence": "0", "opusHead": "4f707573486561640101380180bb0000000000"]
        ))
        var receiver = try #require(ProgramReceiver.start(stream: delayed, firstSequence: 0))
        let offered = receiver.offer(datagram(7, 0, capture: .min, presentation: .min), arrivalLocalNanos: 0, clockAtReceipt: clock)
        #expect(offered)
        let pendingSlot = receiver.beginDecode()
        let slot = try #require(pendingSlot)
        let decision = receiver.finishDecode(slot, decoded: true, clock: clock, playableDelayNanos: 0,
                                             outputLatencyNanos: 0, earliestSubmitNanos: .min)
        #expect(decision == ProgramPlaybackDecision(action: .silence, submitTimeNanos: nil))
    }

    private func finish(_ receiver: inout ProgramReceiver, _ slot: ProgramDecodeSlot) -> ProgramPlaybackDecision? {
        receiver.finishDecode(slot, decoded: true, clock: clock, playableDelayNanos: 20_000_000,
                              outputLatencyNanos: 10_000_000, earliestSubmitNanos: 2_110_000_000)
    }

    private func stream(epoch: UInt32, firstSequence: Int64 = 98) throws -> ProgramStream {
        try #require(ProgramStream.parse(["epoch": epoch, "firstSequence": String(firstSequence), "opusHead": opusHead]))
    }

    private func datagram(
        _ epoch: UInt32, _ sequence: Int64, capture: Int64? = nil, presentation: Int64? = nil, payload: UInt8 = 0xfb
    ) -> Data {
        let captured = capture ?? (3_000_000_000 + (sequence - 100) * DeliveryWindowEstimator.frameDurationNanos)
        var data = Data([0x50, 0x58, 0x41, 1])
        withUnsafeBytes(of: epoch.bigEndian) { data.append(contentsOf: $0) }
        for value in [sequence, captured, presentation ?? captured + 100_000_000] {
            withUnsafeBytes(of: value.bigEndian) { data.append(contentsOf: $0) }
        }
        data.append(payload)
        return data
    }
}

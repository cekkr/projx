import Foundation
import Testing
@testable import ProjXCore

/// Vectors shared with `DelayTransitionTest.kt` and `node/test/spatial.test.ts`.
struct DelayTransitionTests {
    private let ms: Int64 = 1_000_000
    /// P2P §49.1: speaker B's delay at the hillside microphone.
    private let delayB: Int64 = 28_851_143

    @Test func minimumDurationRespectsRateAndAccelerationLimits() {
        // P2P §49.3: 12 ms at 0.1% takes 22.5 s, in either direction.
        #expect(DelayTransition.minimumDurationNanos(deltaNanos: 12 * ms) == 22_500_000_000)
        #expect(DelayTransition.minimumDurationNanos(deltaNanos: -12 * ms) == 22_500_000_000)
        // Small changes are limited by acceleration.
        #expect(DelayTransition.minimumDurationNanos(deltaNanos: 3 * ms) == 5_885_661_913)
        #expect(DelayTransition.minimumDurationNanos(deltaNanos: 1_000) == 107_456_994)
        #expect(DelayTransition.minimumDurationNanos(deltaNanos: 0) == 0)
    }

    @Test func reducingTheDelaySpeedsUpThenReturnsToNominal() {
        let start: Int64 = 1_000
        let transition = DelayTransition(
            startNanos: start,
            durationNanos: 22_500_000_000,
            fromDelayNanos: delayB,
            toDelayNanos: delayB - 12 * ms
        )
        #expect(transition.delayNanos(atNanos: start) == delayB)
        // P(1/4) = 0.103515625 exactly: −1 242 187.5 ns rounds half away from zero.
        #expect(transition.delayNanos(atNanos: start + 5_625_000_000) == 27_608_955)
        #expect(transition.delayNanos(atNanos: start + 11_250_000_000) == delayB - 6 * ms)
        #expect(transition.delayNanos(atNanos: transition.endNanos) == delayB - 12 * ms)

        #expect(transition.contentRate(atNanos: start) == 1)
        #expect(abs(transition.contentRate(atNanos: start + 11_250_000_000) - 1.001) < 1e-12)
        #expect(transition.contentRate(atNanos: transition.endNanos) == 1)
        #expect(abs(ResamplingRatio.pitchShiftCents(contentRate: 1.001) - 1.7303690086875863) < 1e-9)
    }

    @Test func increasingTheDelaySlowsDownAndIntegratesToTheChange() {
        let transition = DelayTransition(startNanos: 0, durationNanos: 22_500_000_000, fromDelayNanos: 0, toDelayNanos: 12 * ms)
        #expect(abs(transition.contentRate(atNanos: 11_250_000_000) - 0.999) < 1e-12)

        // Content played over the ramp falls short of the elapsed time by exactly the added delay.
        let steps = 100_000
        let step = transition.durationNanos / Int64(steps)
        var content = 0.0
        for index in 0..<steps {
            content += transition.contentRate(atNanos: Int64(index) * step + step / 2) * Double(step)
        }
        #expect(abs(content - Double(transition.durationNanos - 12 * ms)) < 1_000)
    }

    @Test func aTargetArrivingMidRampStartsWhenTheRampEnds() throws {
        var trajectory = DelayTrajectory(delayNanos: 0, atNanos: 0)
        #expect(trajectory.delayNanos(atNanos: 5) == 0)
        trajectory.retarget(toDelayNanos: 12 * ms, atNanos: 0)
        let firstEnd = trajectory.current.endNanos
        trajectory.retarget(toDelayNanos: 0, atNanos: firstEnd / 2)
        let queued = try #require(trajectory.queued)
        #expect(queued.startNanos == firstEnd)
        #expect(queued.fromDelayNanos == 12 * ms)
        #expect(trajectory.targetDelayNanos == 0)

        // No jump anywhere: at most 0.1% of each 45 ms step, plus rounding.
        var previous = trajectory.delayNanos(atNanos: 0)
        let step: Int64 = 45_000_000
        var time = step
        while time <= queued.endNanos + step {
            let delay = trajectory.delayNanos(atNanos: time)
            #expect(abs(delay - previous) <= step / 1_000 + 1)
            previous = delay
            time += step
        }
        #expect(trajectory.delayNanos(atNanos: firstEnd) == 12 * ms)
        #expect(trajectory.delayNanos(atNanos: queued.endNanos) == 0)
    }

    @Test func retargetingToTheCurrentTargetKeepsTheRamp() {
        var trajectory = DelayTrajectory(delayNanos: 0, atNanos: 0)
        trajectory.retarget(toDelayNanos: 3 * ms, atNanos: 0)
        let ramp = trajectory.current
        trajectory.retarget(toDelayNanos: 5 * ms, atNanos: 1)
        trajectory.retarget(toDelayNanos: 3 * ms, atNanos: 2)
        #expect(trajectory.current == ramp)
        #expect(trajectory.queued == nil)
    }

    @Test func resamplingCombinesDriftAndContentRate() {
        #expect(abs(ResamplingRatio.sourceFramesPerOutputFrame(sourceSampleRate: 48_000, outputSampleRate: 48_000, contentRate: 1, dacDrift: 1e-4) - 1 / 1.0001) < 1e-15)
        #expect(abs(ResamplingRatio.sourceFramesPerOutputFrame(sourceSampleRate: 44_100, outputSampleRate: 48_000, contentRate: 1.001, dacDrift: 0) - 0.91875 * 1.001) < 1e-15)
        #expect(abs(ResamplingRatio.dacDrift(outputFrames: 48_004_800, nominalSampleRate: 48_000, elapsedNanos: 1_000_000_000_000) - 1e-4) < 1e-12)
    }
}

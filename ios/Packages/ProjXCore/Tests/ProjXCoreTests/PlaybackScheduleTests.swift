import Testing
@testable import ProjXCore

struct PlaybackScheduleTests {
    @Test func submitTimeAppliesOffsetDelayAndLatency() {
        let submit = PlaybackSchedule.localSubmitTimeNanos(
            hostStartNanos: 10_000_000,
            clock: ClockEstimate(offsetNanos: 1_000_000, uncertaintyNanos: 0),
            compensationDelayNanos: 250_000,
            outputLatencyNanos: 50_000
        )
        #expect(submit == 9_200_000)
    }
}

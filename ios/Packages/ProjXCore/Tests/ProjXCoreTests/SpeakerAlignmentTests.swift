import Foundation
import Testing
@testable import ProjXCore

struct SpeakerAlignmentTests {
    @Test func farthestSpeakerIsUnchangedAndNearerSpeakerIsDelayedAndAttenuated() throws {
        let result = SpeakerAlignment.compensate([
            SpeakerPlacement(id: "far", distanceMeters: 20),
            SpeakerPlacement(id: "near", distanceMeters: 10),
        ])
        let far = try #require(result.first { $0.id == "far" })
        let near = try #require(result.first { $0.id == "near" })

        #expect(far.delayNanos == 0)
        #expect(far.gainDb == 0)

        let expectedDelay = AcousticModel.propagationDelaySeconds(distanceMeters: 10) * 1_000_000_000
        #expect(abs(Double(near.delayNanos) - expectedDelay) <= 0.5)
        #expect(abs(near.gainDb - 20 * log10(0.5)) < 1e-9)
        #expect(abs(near.linearGain - 0.5) < 1e-9)
    }

    @Test func gainIsClampedForSpeakersAtTheReferencePoint() throws {
        let result = SpeakerAlignment.compensate([
            SpeakerPlacement(id: "far", distanceMeters: 100),
            SpeakerPlacement(id: "here", distanceMeters: 0),
        ])
        let here = try #require(result.first { $0.id == "here" })

        #expect(here.gainDb == SpeakerAlignment.minimumGainDb)
        let expectedDelay = AcousticModel.propagationDelaySeconds(distanceMeters: 100) * 1_000_000_000
        #expect(abs(Double(here.delayNanos) - expectedDelay) <= 0.5)
    }

    @Test func emptyInputProducesNoCompensation() {
        #expect(SpeakerAlignment.compensate([]).isEmpty)
    }

    @Test func outputPreservesInputOrder() {
        let ids = SpeakerAlignment.compensate([
            SpeakerPlacement(id: "b", distanceMeters: 3),
            SpeakerPlacement(id: "a", distanceMeters: 7),
        ]).map(\.id)
        #expect(ids == ["b", "a"])
    }
}

import Testing
@testable import AppXCore

struct ClockSyncTests {
    /// Host clock 1000 ns ahead, 100 ns each way on the network, 50 ns host processing.
    private let symmetricSample = ClockSample(clientSend: 0, hostReceive: 1_100, hostSend: 1_150, clientReceive: 250)

    @Test func offsetAndRoundTripForSymmetricPath() {
        #expect(symmetricSample.offsetNanos == 1_000)
        #expect(symmetricSample.roundTripNanos == 200)
    }

    @Test func estimatorPrefersSmallestRoundTrip() {
        var estimator = ClockSyncEstimator()
        let slow = ClockSample(clientSend: 0, hostReceive: 1_500, hostSend: 1_550, clientReceive: 1_050)
        estimator.add(slow)
        estimator.add(symmetricSample)

        #expect(estimator.bestSample == symmetricSample)
        #expect(estimator.estimate == ClockEstimate(offsetNanos: 1_000, uncertaintyNanos: 100))
    }

    @Test func estimatorRejectsImpossibleSamples() {
        var estimator = ClockSyncEstimator()
        let receivedBeforeSent = ClockSample(clientSend: 100, hostReceive: 0, hostSend: 0, clientReceive: 50)
        let hostRepliedBeforeReceiving = ClockSample(clientSend: 0, hostReceive: 10, hostSend: 5, clientReceive: 20)
        let hostSlowerThanRoundTrip = ClockSample(clientSend: 0, hostReceive: 0, hostSend: 100, clientReceive: 50)

        let accepted = [receivedBeforeSent, hostRepliedBeforeReceiving, hostSlowerThanRoundTrip].map { estimator.add($0) }

        #expect(accepted == [false, false, false])
        #expect(estimator.estimate == nil)
    }

    @Test func estimatorKeepsOnlyMostRecentWindow() {
        var estimator = ClockSyncEstimator(windowSize: 2)
        let best = ClockSample(clientSend: 0, hostReceive: 0, hostSend: 0, clientReceive: 10)
        estimator.add(best)
        estimator.add(symmetricSample)
        estimator.add(symmetricSample)

        #expect(estimator.samples == [symmetricSample, symmetricSample])
        #expect(estimator.bestSample == symmetricSample)
    }

    @Test func conversionsRoundTrip() {
        let estimate = ClockEstimate(offsetNanos: 1_000, uncertaintyNanos: 0)
        #expect(estimate.hostToLocal(5_000) == 4_000)
        #expect(estimate.localToHost(estimate.hostToLocal(5_000)) == 5_000)
    }
}

import Testing
@testable import ProjXCore

struct AcousticModelTests {
    @Test func speedOfSoundAtReferenceTemperatures() {
        #expect(abs(AcousticModel.speedOfSound(temperatureCelsius: 0) - 331.3) < 1e-9)
        #expect(abs(AcousticModel.speedOfSound(temperatureCelsius: 20) - 343.2) < 0.1)
    }

    @Test func propagationDelayScalesWithDistance() {
        let speed = AcousticModel.speedOfSound(temperatureCelsius: 20)
        #expect(abs(AcousticModel.propagationDelaySeconds(distanceMeters: speed) - 1) < 1e-12)
        #expect(AcousticModel.propagationDelaySeconds(distanceMeters: 0) == 0)
    }
}

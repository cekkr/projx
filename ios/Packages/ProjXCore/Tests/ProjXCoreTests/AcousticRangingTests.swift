import Foundation
import Testing
@testable import ProjXCore

struct AcousticRangingTests {
    @Test func sharedAcousticRangingVectors() throws {
        for row in try vectors("acoustic-ranging") {
            let t1 = try #require(Int64(row[2]))
            let t2 = try #require(Int64(row[3]))
            let result: Int64?
            switch row[1] {
            case "two_way":
                result = AcousticRanging.twoWayPropagationNanos(
                    aHearsANanos: t1, aHearsBNanos: t2, bHearsBNanos: try #require(Int64(row[4])),
                    bHearsANanos: try #require(Int64(row[5])),
                    selfAMeters: try #require(Double(row[6])), selfBMeters: try #require(Double(row[7])),
                    speedOfSound: try #require(Double(row[8]))
                )
            case "one_way":
                let clock = Int64(row[4]).map { ClockEstimate(offsetNanos: $0, uncertaintyNanos: 100) }
                result = AcousticRanging.oneWayPropagationNanos(arrivalLocalNanos: t1, emissionReferenceNanos: t2, clock: clock)
            case "self_latency":
                result = AcousticRanging.selfLatencyNanos(
                    arrivalLocalNanos: t1, commandLocalNanos: t2,
                    selfMeters: try #require(Double(row[6])), speedOfSound: try #require(Double(row[8]))
                )
            default:
                Issue.record("Unknown ranging method: \(row[1])")
                continue
            }
            let expected = Int64(row[9])
            if row[9] != "reject" { try #require(expected != nil) }
            #expect(result == expected, Comment(rawValue: String(row[0])))
        }
    }

    @Test func sharedCalibrationChecks() throws {
        for row in try vectors("calibration-check") {
            let label = Comment(rawValue: String(row[0]))
            if row[1] == "location" {
                let accepted = AcousticRanging.passesLocationGate(
                    acousticDistanceMeters: try #require(Double(row[2])), coarseDistanceMeters: try #require(Double(row[3])),
                    combinedSigmaMeters: try #require(Double(row[4]))
                )
                #expect(accepted == (row[5] == "true"), label)
            } else {
                try #require(row[1] == "route")
                let selected = AcousticRanging.selectOutputLatencyNanos(announceNanos: Int64(row[2]), outputCheckNanos: Int64(row[3]))
                #expect(selected == Int64(row[5]), label)
            }
        }
    }

    @Test func convertsMeasuredPropagationToDistance() throws {
        let speed = AcousticModel.speedOfSound(temperatureCelsius: 20)
        let distance = try #require(AcousticRanging.distanceMeters(propagationNanos: 100_000_000, speedOfSound: speed))
        #expect(abs(distance - 34.32) < 0.01)
        #expect(AcousticRanging.distanceMeters(propagationNanos: -1, speedOfSound: speed) == nil)
        #expect(AcousticRanging.distanceMeters(propagationNanos: 100, speedOfSound: .nan) == nil)
        #expect(AcousticRanging.distanceMeters(propagationNanos: .max, speedOfSound: .greatestFiniteMagnitude) == nil)
    }

    private func vectors(_ name: String) throws -> [[Substring]] {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let file = try String(contentsOf: repo.appending(path: "docs/\(name)-vectors.tsv"), encoding: .utf8)
        return file.split(whereSeparator: \.isNewline).dropFirst().map { $0.split(separator: "\t") }
    }
}

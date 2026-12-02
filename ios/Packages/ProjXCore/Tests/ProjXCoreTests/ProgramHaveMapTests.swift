import Foundation
import Testing
@testable import ProjXCore

struct ProgramHaveMapTests {
    @Test func sharedProgramHaveMapVectors() throws {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let vectors = try String(contentsOf: repo.appending(path: "docs/program-have-map-vectors.tsv"), encoding: .utf8)
        let availability: [Substring: Bool] = ["held": true, "missing": false]
        for line in vectors.split(whereSeparator: \.isNewline).dropFirst() {
            let fields = line.split(separator: "\t")
            let context = Comment(rawValue: String(fields[0]))
            let hex = Array(fields[1].utf8)
            let bytes = try Data(stride(from: 0, to: hex.count, by: 2).map { offset in
                try #require(UInt8(String(decoding: hex[offset..<(offset + 2)], as: UTF8.self), radix: 16))
            })
            let parsed = ProgramHaveMap.parse(bytes)
            if fields[2] == "-" {
                #expect(parsed == nil, context)
                continue
            }
            let map = try #require(parsed)
            #expect(map.epoch == UInt32(fields[2]), context)
            #expect(map.firstSequence == Int64(fields[3]), context)
            #expect(map.encode() == bytes, context)
            for entry in fields[4].split(separator: ",") {
                let query = entry.split(separator: ":")
                let sequence = try #require(Int64(query[0]))
                #expect(map.has(sequence) == availability[query[1]], context)
            }
        }
    }
}

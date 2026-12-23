import Foundation
@testable import ProjXCore

/// One party as a phone experiences it, in the order of its local clock (playback.ts writes the file).
struct Trace {
    enum Event {
        case packet(Data, ClockEstimate?)
        case clock(ClockEstimate?)
        case plan(SpeakerPlan)
        case wake(OutputClockAnchor, earliestWritableFrame: Int64, acousticLatencyNanos: Int64)
    }

    let stream: ProgramStream
    let events: [(atNanos: Int64, event: Event)]

    init(path: String) throws {
        var stream: ProgramStream?
        var events: [(Int64, Event)] = []
        for line in try String(contentsOfFile: path, encoding: .utf8).split(separator: "\n") {
            let f = line.split(separator: "\t").map(String.init)
            if f[0] == "stream" {
                stream = ProgramStream.parse(["epoch": Int(f[1])!, "firstSequence": f[2], "opusHead": f[3]])
                continue
            }
            let at = Int64(f[1])!
            switch f[0] {
            case "packet":
                let hex = Array(f[3].utf8)
                func nibble(_ c: UInt8) -> UInt8 { c <= 0x39 ? c - 0x30 : c - 0x61 + 10 }
                let bytes = stride(from: 0, to: hex.count, by: 2).map { nibble(hex[$0]) << 4 | nibble(hex[$0 + 1]) }
                events.append((at, .packet(Data(bytes), Self.clock(f[2]))))
            case "clock":
                events.append((at, .clock(Self.clock(f[2]))))
            case "plan":
                let bands = BandControls(gainsDb: f[4].split(separator: ",").map { Double($0) }, delaysNanos: Self.integers(f[5]))
                let mix = ChannelMix(gains: f[6].split(separator: ",").map { Double($0)! }, delaysNanos: Self.integers(f[7]))
                events.append((at, .plan(SpeakerPlan(version: Int64(f[2])!, delayNanos: Int64(f[3])!, bands: bands, channelMix: mix))))
            default:
                let anchor = OutputClockAnchor(framePosition: Int64(f[2])!, localNanos: Int64(f[3])!)
                events.append((at, .wake(anchor, earliestWritableFrame: Int64(f[4])!, acousticLatencyNanos: Int64(f[5])!)))
            }
        }
        guard let stream else { throw CocoaError(.fileReadCorruptFile) }
        self.stream = stream
        self.events = events
    }

    private static func clock(_ offset: String) -> ClockEstimate? { Int64(offset).map { ClockEstimate(offsetNanos: $0, uncertaintyNanos: 0) } }
    private static func integers(_ list: String) -> [Int64] { list.split(separator: ",").map { Int64($0)! } }
}

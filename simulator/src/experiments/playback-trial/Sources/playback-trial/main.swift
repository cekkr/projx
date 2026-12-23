import Foundation

guard CommandLine.arguments.count == 4 else { fatalError("Usage: playback-trial replay|live TRACE OUTPUT") }
let trace = try Trace(path: CommandLine.arguments[2])
if CommandLine.arguments[1] == "live" {
    try await live(trace, to: CommandLine.arguments[3])
} else {
    try replay(trace, to: CommandLine.arguments[3])
}

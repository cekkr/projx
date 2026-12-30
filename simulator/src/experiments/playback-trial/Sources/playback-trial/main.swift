import Foundation

let arguments = CommandLine.arguments
switch (arguments.count, arguments.dropFirst().first) {
case (4, "live"):
    try await live(try Trace(path: arguments[2]), to: arguments[3])
case (4, "replay"):
    try replay(try Trace(path: arguments[2]), to: arguments[3])
case (8, "party"):
    try await party(url: arguments[2], code: arguments[3], stageMs: arguments[4], seconds: Double(arguments[5])!, to: arguments[6], radioPort: UInt16(arguments[7])!)
default:
    fatalError("Usage: playback-trial replay|live TRACE OUTPUT, or party URL CODE STAGE_MS SECONDS OUTPUT RADIO_PORT")
}

// Local codec adapter for the development experiment, not product microphone capture or DSP.
// swift -module-cache-path /tmp/projx-swift-cache decode-macos.swift INPUT OUTPUT.f32 OFFSET_S [DURATION_S]
import AVFoundation

if CommandLine.arguments.count < 4 || CommandLine.arguments.count > 5 {
    fatalError("Usage: decode-macos.swift INPUT OUTPUT.f32 OFFSET_S [DURATION_S]")
}
guard let offset = Double(CommandLine.arguments[3]), offset.isFinite, offset >= 0,
      let duration = Double(CommandLine.arguments.count == 5 ? CommandLine.arguments[4] : "60"),
      duration.isFinite, duration > 0, duration <= 120 else {
    fatalError("Offset must be nonnegative and duration within (0,120] seconds")
}
let file = try AVAudioFile(forReading: URL(fileURLWithPath: CommandLine.arguments[1]))
let rate = file.processingFormat.sampleRate
guard offset * rate < Double(file.length) else { fatalError("Offset is past the end of the track") }
file.framePosition = AVAudioFramePosition(offset * rate)
let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(duration * rate))!
try file.read(into: buffer)
let channels = Int(buffer.format.channelCount)
var mono = [Float](repeating: 0, count: Int(buffer.frameLength))
for i in mono.indices {
    for c in 0..<channels { mono[i] += buffer.floatChannelData![c][i] / Float(channels) }
}
try mono.withUnsafeBytes { try Data($0).write(to: URL(fileURLWithPath: CommandLine.arguments[2])) }
print("\(rate) Hz; \(Double(mono.count) / rate) s decoded; track \(Double(file.length) / rate) s")

// swift-tools-version: 6.0
// Runs the iOS app's own playback sources (symlinked) on a Mac: see simulator/src/experiments/playback-main.ts.
import PackageDescription

let package = Package(
    name: "playback-trial",
    platforms: [.macOS(.v14)],
    dependencies: [.package(path: "../../../../ios/Packages/ProjXCore")],
    targets: [.executableTarget(name: "playback-trial", dependencies: ["ProjXCore"])]
)

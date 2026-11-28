// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "ProjXCore",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "ProjXCore", targets: ["ProjXCore"]),
    ],
    targets: [
        .target(name: "ProjXCore"),
        .testTarget(name: "ProjXCoreTests", dependencies: ["ProjXCore"]),
    ]
)

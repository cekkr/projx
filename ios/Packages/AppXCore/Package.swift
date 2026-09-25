// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "AppXCore",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "AppXCore", targets: ["AppXCore"]),
    ],
    targets: [
        .target(name: "AppXCore"),
        .testTarget(name: "AppXCoreTests", dependencies: ["AppXCore"]),
    ]
)

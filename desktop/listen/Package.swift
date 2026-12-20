// swift-tools-version: 6.2
// sumi-listen: on-device meeting capture + transcription helper bundled in Sumi.app.
import PackageDescription

let package = Package(
    name: "sumi-listen",
    platforms: [.macOS("14.2")],
    products: [.executable(name: "sumi-listen", targets: ["SumiListen"])],
    dependencies: [
        // ASR + VAD only: no TTS frontend, no diarizer, no text-normalization staticlib.
        .package(url: "https://github.com/FluidInference/FluidAudio.git", exact: "0.18.7", traits: []),
    ],
    targets: [
        .executableTarget(
            name: "SumiListen",
            dependencies: [.product(name: "FluidAudio", package: "FluidAudio")],
            path: "Sources/SumiListen",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)

import FluidAudio
import Foundation

// sumi-listen status            → {"type":"status","models_ready":bool}
// sumi-listen prepare           → progress events, then {"type":"ready"}
// sumi-listen record --out DIR [--system] [--input-file WAV]
//                               → ready / level / segment events; stops on "stop" from stdin,
//                                 stdin EOF, SIGINT or SIGTERM, then {"type":"done",...}
//                                 --input-file replaces the microphone (tests only) and stops at file end.
// sumi-listen dictate [--input-file WAV]
//                               → microphone only, no audio file; same events, then {"type":"done"}

let precision: SenseVoiceEncoderPrecision = .int8

func modelsReady() -> Bool {
    let dir = MLModelConfigurationUtils.defaultModelsDirectory(for: .senseVoiceSmall)
    return SenseVoiceModels.modelsExist(at: dir, precision: precision)
}

func progressHandler(_ stage: String) -> ProgressHandler {
    { p in
        var fields: [String: Any] = ["type": "progress", "stage": stage, "fraction": p.fractionCompleted]
        switch p.phase {
        case .listing: fields["phase"] = "listing"
        case .downloading: fields["phase"] = "download"
        case .compiling: fields["phase"] = "compile"
        }
        Output.emit(fields)
    }
}

/// SenseVoice text-norm embed: 14 = with ITN (punctuation, digits), 15 = plain text (the library default).
let textNormWithITN: Int32 = 14

func loadModels(punctuate: Bool = false) async throws -> (SenseVoiceManager, VadManager) {
    let models = try await SenseVoiceModels.downloadAndLoad(precision: precision, progressHandler: progressHandler("asr"))
    let asr = punctuate ? SenseVoiceManager(models: models, textNorm: textNormWithITN) : SenseVoiceManager(models: models)
    let vad = try await VadManager(config: .default, progressHandler: progressHandler("vad"))
    return (asr, vad)
}

func argValue(_ name: String) -> String? {
    let args = CommandLine.arguments
    guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
    return args[i + 1]
}

/// Meeting recording when `dictation` is false; otherwise microphone-only recognition that keeps no audio.
func record(dictation: Bool = false) async -> Int32 {
    var outURL: URL?
    if !dictation {
        guard let outDir = argValue("--out") else {
            Output.error("usage", "record needs --out <dir>")
            return 2
        }
        let url = URL(fileURLWithPath: outDir, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        } catch {
            Output.error("output_dir", "Cannot create the recording folder.")
            return 1
        }
        outURL = url
    }
    let wantSystem = !dictation && CommandLine.arguments.contains("--system")

    let inputFile = argValue("--input-file")
    if inputFile == nil, !(await MicSource.requestAccess()) {
        Output.error("mic_denied", CaptureError.micDenied.description)
        return 1
    }

    let asr: SenseVoiceManager
    let vad: VadManager
    do {
        (asr, vad) = try await loadModels(punctuate: dictation)
    } catch {
        Output.error("model_failed", "Could not load the speech model. Check the network or proxy and try again.")
        Output.log("model load failed: \(error)")
        return 1
    }
    let recognizer = Recognizer(asr: asr)
    let startedAt = Date()

    var pipelines: [SourcePipeline] = []
    var sources: [AudioSource] = []
    do {
        let mic = try SourcePipeline(name: "mic", vad: vad, recognizer: recognizer, fileURL: outURL?.appendingPathComponent("mic.m4a"), startedAt: startedAt)
        let micSource: AudioSource
        if let inputFile {
            let fs = FileSource(url: URL(fileURLWithPath: inputFile))
            fs.onFinished = { kill(getpid(), SIGTERM) }
            micSource = fs
        } else {
            micSource = MicSource()
        }
        try micSource.start { mic.feed($0) }
        pipelines.append(mic)
        sources.append(micSource)
    } catch {
        Output.error("mic_failed", (error as? CaptureError)?.description ?? "Could not start the microphone.")
        return 1
    }
    if wantSystem {
        do {
            // A second VAD instance keeps per-source model state independent.
            let sysVad = try await VadManager(config: .default)
            let sys = try SourcePipeline(name: "system", vad: sysVad, recognizer: recognizer, fileURL: outURL?.appendingPathComponent("system.m4a"), startedAt: startedAt)
            let sysSource = SystemAudioSource()
            try sysSource.start { sys.feed($0) }
            pipelines.append(sys)
            sources.append(sysSource)
        } catch {
            // Keep recording the room; tell the UI the call side is missing.
            Output.error("system_audio_failed", (error as? CaptureError)?.description ?? "System audio capture is unavailable.")
        }
    }
    Output.emit(["type": "ready", "sources": pipelines.map(\.name)])

    let runners = pipelines.map { p in Task { await p.run() } }
    await waitForStop()
    for s in sources { s.stop() }
    for p in pipelines { p.finish() }
    for r in runners { await r.value }

    var files: [[String: Any]] = []
    for p in pipelines where p.durationMS > 0 {
        if let url = p.fileURL {
            files.append(["source": p.name, "path": url.path, "duration_ms": p.durationMS])
        }
    }
    Output.emit(["type": "done", "files": files, "duration_ms": Int64(Date().timeIntervalSince(startedAt) * 1000)])
    return 0
}

/// Resolves on "stop" from stdin, stdin EOF (parent died), SIGINT, or SIGTERM.
func waitForStop() async {
    await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
        let once = OnceFlag()
        let resume = { if once.set() { cont.resume() } }
        signal(SIGINT, SIG_IGN)
        signal(SIGTERM, SIG_IGN)
        let sigint = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
        let sigterm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        sigint.setEventHandler(handler: resume)
        sigterm.setEventHandler(handler: resume)
        sigint.resume()
        sigterm.resume()
        Signals.keep = [sigint, sigterm]
        Thread.detachNewThread {
            while let line = readLine() {
                if line.trimmingCharacters(in: .whitespaces) == "stop" { break }
            }
            resume()
        }
    }
}

enum Signals {
    nonisolated(unsafe) static var keep: [DispatchSourceSignal] = []
}

final class OnceFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    func set() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if done { return false }
        done = true
        return true
    }
}

let command = CommandLine.arguments.dropFirst().first ?? ""
let exitCode: Int32
switch command {
case "status":
    Output.emit(["type": "status", "models_ready": modelsReady()])
    exitCode = 0
case "prepare":
    do {
        _ = try await loadModels()
        Output.emit(["type": "ready"])
        exitCode = 0
    } catch {
        Output.error("model_failed", "Could not download or prepare the speech model. Check the network or proxy and try again.")
        Output.log("prepare failed: \(error)")
        exitCode = 1
    }
case "record":
    exitCode = await record()
case "dictate":
    exitCode = await record(dictation: true)
default:
    Output.error("usage", "usage: sumi-listen status | prepare | record --out <dir> [--system] | dictate")
    exitCode = 2
}
exit(exitCode)

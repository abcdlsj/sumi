import AVFoundation
import FluidAudio
import Foundation

/// Shared recognizer state: one model instance and one global segment counter across sources.
actor Recognizer {
    private let asr: SenseVoiceManager
    private var nextSeq: Int64 = 1

    init(asr: SenseVoiceManager) {
        self.asr = asr
    }

    /// Returns the next seq and the recognized text, or nil when the clip holds no speech.
    func recognize(_ samples: [Float]) async -> (Int64, String)? {
        guard let result = try? await asr.transcribeDetailed(audio: samples) else { return nil }
        let text = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty || result.language == "nospeech" { return nil }
        let seq = nextSeq
        nextSeq += 1
        return (seq, text)
    }
}

/// Per-source loop: VAD splits the stream at pauses, each utterance goes to the recognizer,
/// and the same 16 kHz samples are written to the source's m4a file (none for dictation).
final class SourcePipeline {
    let name: String
    private let vad: VadManager
    private let recognizer: Recognizer
    private let file: AVAudioFile?
    /// Milliseconds between the recording start and this source's first sample.
    private var offsetMS: Int64 = -1
    private let startedAt: Date

    private let stream: AsyncStream<[Float]>
    private let continuation: AsyncStream<[Float]>.Continuation

    private static let chunk = VadManager.chunkSize
    /// Force a cut so a monologue still shows up while the speaker keeps going.
    private static let maxUtteranceSamples = Int(targetSampleRate * 15)
    private static let minUtteranceSamples = Int(targetSampleRate * 0.3)
    private static let vadConfig = VadSegmentationConfig(minSpeechDuration: 0.25, minSilenceDuration: 0.4, speechPadding: 0.15)
    /// How far back a forced cut may move to land on the quietest VAD chunk.
    private static let forcedCutLookback = Int(targetSampleRate * 4)

    init(name: String, vad: VadManager, recognizer: Recognizer, fileURL: URL?, startedAt: Date) throws {
        self.name = name
        self.vad = vad
        self.recognizer = recognizer
        self.startedAt = startedAt
        file = try fileURL.map { try AVAudioFile(
            forWriting: $0,
            settings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVSampleRateKey: targetSampleRate,
                AVNumberOfChannelsKey: 1,
                AVEncoderBitRateKey: 32_000,
            ],
            commonFormat: .pcmFormatFloat32,
            interleaved: false
        ) }
        (stream, continuation) = AsyncStream<[Float]>.makeStream(bufferingPolicy: .unbounded)
    }

    /// Called from capture callbacks on arbitrary threads.
    func feed(_ samples: [Float]) {
        continuation.yield(samples)
    }

    func finish() {
        continuation.finish()
    }

    var fileURL: URL? { file?.url }
    private(set) var durationMS: Int64 = 0

    func run() async {
        var pending: [Float] = []
        // Rolling window of samples since the last committed cut; base is its absolute index.
        var window: [Float] = []
        var windowBase = 0
        var speechStart: Int?
        var processed = 0
        var state = await vad.makeStreamState()
        var lastLevel = Date.distantPast
        // (end sample, speech probability) per VAD chunk inside the current utterance.
        var probs: [(Int, Float)] = []

        func cut(to end: Int) async {
            guard let start = speechStart else { return }
            let from = max(0, start - windowBase)
            let to = min(window.count, end - windowBase)
            if to - from >= Self.minUtteranceSamples {
                let clip = Array(window[from..<to])
                if let (seq, text) = await recognizer.recognize(clip) {
                    Output.emit([
                        "type": "segment", "seq": seq, "source": name,
                        "start_ms": offsetMS + Int64(start) * 1000 / Int64(targetSampleRate),
                        "end_ms": offsetMS + Int64(end) * 1000 / Int64(targetSampleRate),
                        "text": text,
                    ])
                }
            }
            let drop = max(0, min(window.count, end - windowBase))
            window.removeFirst(drop)
            windowBase += drop
        }

        for await samples in stream {
            if offsetMS < 0 {
                offsetMS = Int64(Date().timeIntervalSince(startedAt) * 1000)
            }
            write(samples)
            pending.append(contentsOf: samples)
            if Date().timeIntervalSince(lastLevel) > 0.2 {
                lastLevel = Date()
                Output.emit(["type": "level", "source": name, "rms": Self.rms(samples)])
            }
            while pending.count >= Self.chunk {
                let block = Array(pending.prefix(Self.chunk))
                pending.removeFirst(Self.chunk)
                window.append(contentsOf: block)
                processed += block.count
                guard let res = try? await vad.processStreamingChunk(block, state: state, config: Self.vadConfig) else { continue }
                state = res.state
                if let ev = res.event {
                    if ev.isStart, speechStart == nil {
                        speechStart = ev.sampleIndex
                        probs.removeAll()
                    } else if ev.isEnd, speechStart != nil {
                        await cut(to: ev.sampleIndex)
                        speechStart = nil
                    }
                }
                if speechStart != nil {
                    probs.append((processed, res.probability))
                }
                if let start = speechStart, processed - start >= Self.maxUtteranceSamples {
                    // Cut where speech was least likely in the last few seconds so a word is not split.
                    let floor = processed - Self.forcedCutLookback
                    let at = probs.filter { $0.0 > floor && $0.0 > start + Self.minUtteranceSamples }
                        .min { $0.1 < $1.1 }?.0 ?? processed
                    await cut(to: at)
                    speechStart = at
                    probs.removeAll { $0.0 <= at }
                }
                if speechStart == nil, window.count > Self.chunk * 4 {
                    // Keep a little pre-roll for the next start event; drop the rest of the silence.
                    let drop = window.count - Self.chunk * 2
                    window.removeFirst(drop)
                    windowBase += drop
                }
            }
        }
        // Stream closed: flush whatever the speaker was still saying.
        window.append(contentsOf: pending)
        processed += pending.count
        if speechStart != nil {
            await cut(to: processed)
        }
        durationMS = Int64(processed) * 1000 / Int64(targetSampleRate)
    }

    private func write(_ samples: [Float]) {
        guard let file else { return }
        guard let buf = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: AVAudioFrameCount(samples.count)) else { return }
        buf.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { src in
            buf.floatChannelData![0].update(from: src.baseAddress!, count: samples.count)
        }
        do {
            try file.write(from: buf)
        } catch {
            Output.log("write \(name) audio failed")
        }
    }

    private static func rms(_ s: [Float]) -> Double {
        guard !s.isEmpty else { return 0 }
        var sum: Float = 0
        for x in s { sum += x * x }
        return Double((sum / Float(s.count)).squareRoot())
    }
}

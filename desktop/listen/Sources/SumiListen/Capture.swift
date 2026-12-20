import AVFoundation
import CoreAudio
import Foundation

/// 16 kHz mono float, the format both VAD and SenseVoice expect.
let targetSampleRate: Double = 16_000
let targetFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: targetSampleRate, channels: 1, interleaved: false)!

/// Converts arbitrary device buffers to 16 kHz mono float samples.
final class Resampler {
    private let converter: AVAudioConverter

    init?(from format: AVAudioFormat) {
        guard let c = AVAudioConverter(from: format, to: targetFormat) else { return nil }
        converter = c
    }

    func convert(_ buffer: AVAudioPCMBuffer) -> [Float] {
        let ratio = targetSampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else { return [] }
        var fed = false
        var err: NSError?
        converter.convert(to: out, error: &err) { _, status in
            if fed {
                status.pointee = .noDataNow
                return nil
            }
            fed = true
            status.pointee = .haveData
            return buffer
        }
        guard err == nil, let ch = out.floatChannelData else { return [] }
        return Array(UnsafeBufferPointer(start: ch[0], count: Int(out.frameLength)))
    }
}

protocol AudioSource: AnyObject {
    func start(onSamples: @escaping ([Float]) -> Void) throws
    func stop()
}

enum CaptureError: Error, CustomStringConvertible {
    case micDenied
    case noInputDevice
    case systemAudio(String)

    var description: String {
        switch self {
        case .micDenied: return "Microphone access was denied. Allow Sumi in System Settings › Privacy & Security › Microphone."
        case .noInputDevice: return "No microphone is available."
        case .systemAudio(let s): return "System audio capture failed: \(s)"
        }
    }
}

/// Default input device through AVAudioEngine.
final class MicSource: AudioSource {
    private let engine = AVAudioEngine()

    static func requestAccess() async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return true
        case .notDetermined: return await AVCaptureDevice.requestAccess(for: .audio)
        default: return false
        }
    }

    func start(onSamples: @escaping ([Float]) -> Void) throws {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0, let resampler = Resampler(from: format) else {
            throw CaptureError.noInputDevice
        }
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in
            let samples = resampler.convert(buffer)
            if !samples.isEmpty { onSamples(samples) }
        }
        engine.prepare()
        try engine.start()
    }

    func stop() {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }
}

/// Everything the system plays (call audio from Zoom, Feishu, a browser...) through a Core Audio
/// process tap on a private aggregate device. Needs macOS 14.2+ and the "System Audio Recording" permission;
/// when that permission is denied the tap delivers silence rather than an error.
final class SystemAudioSource: AudioSource {
    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggregateID = AudioObjectID(kAudioObjectUnknown)
    private var procID: AudioDeviceIOProcID?
    private let queue = DispatchQueue(label: "sumi-listen.system-audio")

    func start(onSamples: @escaping ([Float]) -> Void) throws {
        let desc = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
        desc.uuid = UUID()
        desc.muteBehavior = .unmuted
        desc.isPrivate = true
        var tap = AudioObjectID(kAudioObjectUnknown)
        var status = AudioHardwareCreateProcessTap(desc, &tap)
        guard status == noErr else { throw CaptureError.systemAudio("create tap (\(status))") }
        tapID = tap

        var asbd = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        var addr = AudioObjectPropertyAddress(mSelector: kAudioTapPropertyFormat, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        status = AudioObjectGetPropertyData(tapID, &addr, 0, nil, &size, &asbd)
        guard status == noErr, let format = AVAudioFormat(streamDescription: &asbd), let resampler = Resampler(from: format) else {
            stop()
            throw CaptureError.systemAudio("read tap format (\(status))")
        }

        let outputUID = try Self.defaultOutputUID()
        let aggregate: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Sumi Meeting Tap",
            kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceMainSubDeviceKey: outputUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outputUID]],
            kAudioAggregateDeviceTapListKey: [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: desc.uuid.uuidString]],
        ]
        var agg = AudioObjectID(kAudioObjectUnknown)
        status = AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &agg)
        guard status == noErr else {
            stop()
            throw CaptureError.systemAudio("create aggregate device (\(status))")
        }
        aggregateID = agg

        var proc: AudioDeviceIOProcID?
        status = AudioDeviceCreateIOProcIDWithBlock(&proc, aggregateID, queue) { _, inInputData, _, _, _ in
            guard let pcm = AVAudioPCMBuffer(pcmFormat: format, bufferListNoCopy: inInputData, deallocator: nil) else { return }
            let samples = resampler.convert(pcm)
            if !samples.isEmpty { onSamples(samples) }
        }
        guard status == noErr, let proc else {
            stop()
            throw CaptureError.systemAudio("create IO proc (\(status))")
        }
        procID = proc
        status = AudioDeviceStart(aggregateID, proc)
        guard status == noErr else {
            stop()
            throw CaptureError.systemAudio("start device (\(status))")
        }
    }

    func stop() {
        if aggregateID != kAudioObjectUnknown, let procID {
            AudioDeviceStop(aggregateID, procID)
            AudioDeviceDestroyIOProcID(aggregateID, procID)
        }
        procID = nil
        if aggregateID != kAudioObjectUnknown {
            AudioHardwareDestroyAggregateDevice(aggregateID)
            aggregateID = AudioObjectID(kAudioObjectUnknown)
        }
        if tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = AudioObjectID(kAudioObjectUnknown)
        }
    }

    private static func defaultOutputUID() throws -> String {
        var device = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultSystemOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &device)
        guard status == noErr else { throw CaptureError.systemAudio("default output device (\(status))") }
        var uid: Unmanaged<CFString>?
        size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        addr.mSelector = kAudioDevicePropertyDeviceUID
        status = AudioObjectGetPropertyData(device, &addr, 0, nil, &size, &uid)
        guard status == noErr, let uid else { throw CaptureError.systemAudio("output device UID (\(status))") }
        return uid.takeRetainedValue() as String
    }
}

/// Test-only source: plays a file into the pipeline at real-time pace, so segmentation and
/// recognition can be checked without microphone or system-audio permission prompts.
final class FileSource: AudioSource {
    private let url: URL
    private var task: Task<Void, Never>?
    var onFinished: (() -> Void)?

    init(url: URL) {
        self.url = url
    }

    func start(onSamples: @escaping ([Float]) -> Void) throws {
        let file = try AVAudioFile(forReading: url)
        guard let resampler = Resampler(from: file.processingFormat) else { throw CaptureError.noInputDevice }
        let chunk = AVAudioFrameCount(file.processingFormat.sampleRate / 10)
        let done = onFinished
        task = Task.detached {
            while file.framePosition < file.length, !Task.isCancelled {
                guard let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: chunk),
                    (try? file.read(into: buf, frameCount: chunk)) != nil, buf.frameLength > 0
                else { break }
                onSamples(resampler.convert(buf))
                try? await Task.sleep(nanoseconds: 100_000_000)
            }
            done?()
        }
    }

    func stop() {
        task?.cancel()
    }
}

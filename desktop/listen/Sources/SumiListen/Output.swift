import Foundation

/// Line-delimited JSON events on stdout. The desktop shell reads one object per line.
/// Never put transcript text in stderr: stderr ends up in desktop logs.
enum Output {
    private static let lock = NSLock()

    static func emit(_ fields: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]) else { return }
        lock.lock()
        defer { lock.unlock() }
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([0x0A]))
    }

    static func error(_ code: String, _ message: String) {
        emit(["type": "error", "code": code, "message": message])
    }

    /// Diagnostics without user content.
    static func log(_ message: String) {
        FileHandle.standardError.write(Data(("sumi-listen: " + message + "\n").utf8))
    }
}

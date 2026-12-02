import Foundation

@MainActor
final class ServerStore: ObservableObject {
    private static let activeKey = "sumi.ios.active_server"
    private static let historyKey = "sumi.ios.recent_servers"

    @Published var activeURL: URL?
    @Published var recentServers: [String] = []

    init() {
        let defaults = UserDefaults.standard
        self.recentServers = defaults.stringArray(forKey: Self.historyKey) ?? []

        if let override = Self.launchServerOverride(), let url = try? Self.normalize(override) {
            self.activeURL = url
            remember(url.absoluteString)
            return
        }

        if let saved = defaults.string(forKey: Self.activeKey), let url = URL(string: saved) {
            self.activeURL = url
        }
    }

    private static func launchServerOverride() -> String? {
        let args = ProcessInfo.processInfo.arguments
        if let idx = args.firstIndex(of: "-sumi-server"), idx + 1 < args.count {
            return args[idx + 1]
        }
        if let env = ProcessInfo.processInfo.environment["SUMI_SERVER_URL"], !env.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return env
        }
        return nil
    }

    static func normalize(_ raw: String) throws -> URL {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw ServerError.invalidURL("Enter a Sumi server URL.")
        }
        let withScheme: String
        if trimmed.contains("://") {
            withScheme = trimmed
        } else {
            withScheme = "https://" + trimmed
        }
        guard var components = URLComponents(string: withScheme),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty else {
            throw ServerError.invalidURL("Use a valid http:// or https:// server address.")
        }
        components.scheme = scheme
        if components.path == "/" {
            components.path = ""
        }
        components.query = nil
        components.fragment = nil
        guard let url = components.url else {
            throw ServerError.invalidURL("Unable to parse server address.")
        }
        return url
    }

    static func displayLabel(for url: URL) -> String {
        let host = url.host ?? url.absoluteString
        if let port = url.port {
            return "\(host):\(port)"
        }
        return host
    }

    func verifyAndConnect(_ raw: String) async throws -> URL {
        let url = try Self.normalize(raw)
        let healthURL = url.appendingPathComponent("api/v1/health")

        var req = URLRequest(url: healthURL)
        req.timeoutInterval = 8
        req.cachePolicy = .reloadIgnoringLocalCacheData

        do {
            let (_, resp) = try await URLSession.shared.data(for: req)
            guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                throw ServerError.unreachable("Server responded with an unexpected status.")
            }
        } catch let err as ServerError {
            throw err
        } catch {
            throw ServerError.unreachable("Could not reach \(Self.displayLabel(for: url)). Check the address or tunnel.")
        }

        activeURL = url
        UserDefaults.standard.set(url.absoluteString, forKey: Self.activeKey)
        remember(url.absoluteString)
        return url
    }

    func disconnect() {
        activeURL = nil
        UserDefaults.standard.removeObject(forKey: Self.activeKey)
    }

    func removeRecent(_ raw: String) {
        recentServers.removeAll { $0 == raw }
        UserDefaults.standard.set(recentServers, forKey: Self.historyKey)
    }

    private func remember(_ normalized: String) {
        var next = recentServers.filter { $0 != normalized }
        next.insert(normalized, at: 0)
        if next.count > 6 {
            next = Array(next.prefix(6))
        }
        recentServers = next
        UserDefaults.standard.set(next, forKey: Self.historyKey)
    }
}

enum ServerError: LocalizedError {
    case invalidURL(String)
    case unreachable(String)

    var errorDescription: String? {
        switch self {
        case .invalidURL(let msg), .unreachable(let msg):
            return msg
        }
    }
}

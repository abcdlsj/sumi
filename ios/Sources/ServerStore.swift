import Foundation

@MainActor
final class ServerStore: ObservableObject {
    private static let activeKey = "sumi.ios.active_server"
    private static let historyKey = "sumi.ios.recent_servers"

    let tailnet: TailnetManager

    @Published var activeURL: URL?
    @Published var proxyURL: URL?
    @Published var preparingTailnet = false
    @Published var tailnetPrepError: String?
    @Published var recentServers: [String] = []
    @Published var lastConnectedToken = UUID()

    var webViewURL: URL? {
        guard let activeURL else { return nil }
        if tailnet.enabled {
            return proxyURL
        }
        return activeURL
    }

    init(tailnet: TailnetManager) {
        self.tailnet = tailnet
        let defaults = UserDefaults.standard
        self.recentServers = defaults.stringArray(forKey: Self.historyKey) ?? []

        if let override = Self.launchServerOverride(), let url = try? Self.normalize(override) {
            self.activeURL = url
            remember(url.absoluteString)
            prepareActiveConnectionIfNeeded()
            return
        }

        if let saved = defaults.string(forKey: Self.activeKey), let url = URL(string: saved) {
            self.activeURL = url
            prepareActiveConnectionIfNeeded()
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

    func syncProxyURL(_ raw: String?) {
        guard tailnet.enabled,
              activeURL != nil,
              let raw, !raw.isEmpty,
              let url = URL(string: raw),
              proxyURL != url else { return }
        proxyURL = url
    }

    func prepareActiveConnectionIfNeeded() {
        guard let activeURL else {
            proxyURL = nil
            preparingTailnet = false
            tailnetPrepError = nil
            return
        }
        guard tailnet.enabled else {
            proxyURL = nil
            preparingTailnet = false
            tailnetPrepError = nil
            return
        }

        preparingTailnet = true
        tailnetPrepError = nil
        tailnet.preconfigureTarget(activeURL)
        Task {
            do {
                // Expose the loopback proxy URL immediately so WKWebView can boot from the
                // local static asset cache in parallel with Direct Race and tsnet startup.
                let localProxy = try await tailnet.setTargetOptimistic(activeURL)
                if self.activeURL == activeURL && self.tailnet.enabled {
                    self.proxyURL = localProxy
                    self.tailnetPrepError = nil
                }

                try await tailnet.waitUntilRunning(timeout: 15)
                if self.activeURL == activeURL && self.tailnet.enabled {
                    self.tailnetPrepError = nil
                }
            } catch TailnetError.needsLogin {
                // ContentView observes tailnet.status.needsLogin and presents the sign-in flow.
            } catch {
                if self.activeURL == activeURL && self.tailnet.enabled {
                    self.tailnetPrepError = error.localizedDescription
                }
            }
            self.preparingTailnet = false
        }
    }

    func verifyAndConnect(_ raw: String) async throws -> URL {
        let url = try Self.normalize(raw)
        let probeBase: URL
        if tailnet.enabled {
            probeBase = try await tailnet.setTarget(url)
        } else {
            probeBase = url
        }

        let healthURL = probeBase.appendingPathComponent("api/v1/health")

        var req = URLRequest(url: healthURL)
        req.timeoutInterval = tailnet.enabled ? 12 : 8
        req.cachePolicy = .reloadIgnoringLocalCacheData

        do {
            let (_, resp) = try await URLSession.shared.data(for: req)
            guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                throw ServerError.unreachable("Server responded with an unexpected status.")
            }
        } catch let err as ServerError {
            throw err
        } catch {
            let hint = tailnet.enabled
                ? "Could not reach \(Self.displayLabel(for: url)) over Built-in Tailnet."
                : "Could not reach \(Self.displayLabel(for: url)). Check the address or tunnel."
            throw ServerError.unreachable(hint)
        }

        activeURL = url
        proxyURL = tailnet.enabled ? probeBase : nil
        tailnetPrepError = nil
        lastConnectedToken = UUID()
        UserDefaults.standard.set(url.absoluteString, forKey: Self.activeKey)
        remember(url.absoluteString)
        return url
    }

    func disconnect() {
        activeURL = nil
        proxyURL = nil
        preparingTailnet = false
        tailnetPrepError = nil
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

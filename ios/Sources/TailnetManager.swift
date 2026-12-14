import AuthenticationServices
import CFNetwork
import Foundation
import Network
import os
import UIKit
#if canImport(SumiTailnet)
import SumiTailnet
#endif

struct TailnetStartupMetrics: Decodable, Equatable {
    let srvStartMs: Int64?
    let controlReadyMs: Int64?
    let directRaceMs: Int64?
    let directWinner: Bool?
    let route: String?
    let netmapCacheFound: Bool?
    let systemProxy: String?
    let assetCacheHits: Int64?
    let assetCacheEntries: Int?

    enum CodingKeys: String, CodingKey {
        case srvStartMs = "srv_start_ms"
        case controlReadyMs = "control_ready_ms"
        case directRaceMs = "direct_race_ms"
        case directWinner = "direct_winner"
        case route
        case netmapCacheFound = "netmap_cache_found"
        case systemProxy = "system_proxy"
        case assetCacheHits = "asset_cache_hits"
        case assetCacheEntries = "asset_cache_entries"
    }
}

struct TailnetStatus: Decodable, Equatable {
    let state: String
    let directReady: Bool?
    let selfIP: String?
    let dnsName: String?
    let tailnetName: String?
    let authURL: String?
    let proxyURL: String?
    let targetURL: String?
    let lastError: String?
    let metrics: TailnetStartupMetrics?

    enum CodingKeys: String, CodingKey {
        case state
        case directReady = "direct_ready"
        case selfIP = "self_ip"
        case dnsName = "dns_name"
        case tailnetName = "tailnet_name"
        case authURL = "auth_url"
        case proxyURL = "proxy_url"
        case targetURL = "target_url"
        case lastError = "last_error"
        case metrics
    }

    static let stopped = TailnetStatus(
        state: "stopped",
        directReady: nil,
        selfIP: nil,
        dnsName: nil,
        tailnetName: nil,
        authURL: nil,
        proxyURL: nil,
        targetURL: nil,
        lastError: nil,
        metrics: nil
    )

    var isRunning: Bool { state == "running" }
    var isDirectReady: Bool { directReady == true }
    var isReady: Bool { isRunning || isDirectReady }
    var needsLogin: Bool { state == "needs_login" }
    var isStarting: Bool { state == "starting" }

    var metricsSummary: String? {
        guard let m = metrics else { return nil }
        var parts: [String] = []
        if m.route == "direct", let ms = m.directRaceMs {
            parts.append("direct \(ms)ms")
        } else if let ms = m.controlReadyMs, ms > 0 {
            if ms >= 1000 {
                parts.append(String(format: "tsnet %.1fs", Double(ms) / 1000.0))
            } else {
                parts.append("tsnet \(ms)ms")
            }
        } else if let ms = m.srvStartMs, ms > 0 {
            parts.append("init \(ms)ms")
        }
        if let hits = m.assetCacheHits, hits > 0 {
            parts.append("cache \(hits) hits")
        } else if let entries = m.assetCacheEntries, entries > 0 {
            parts.append("cache \(entries) files")
        }
        if let proxy = m.systemProxy, !proxy.isEmpty {
            parts.append("proxy \(proxy)")
        }
        if let nm = m.netmapCacheFound {
            parts.append(nm ? "netmap cached" : "netmap cold")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

struct DiscoveredTailnetServer: Decodable, Identifiable, Equatable {
    let url: String
    let host: String
    let dnsName: String?
    let os: String?
    let appVersion: String?

    var id: String { url }

    enum CodingKeys: String, CodingKey {
        case url
        case host
        case dnsName = "dns_name"
        case os
        case appVersion = "app_version"
    }
}

private struct TailnetDiscoverResponse: Decodable {
    let ok: Bool
    let servers: [DiscoveredTailnetServer]?
    let error: String?
}

private struct TailnetTargetResponse: Decodable {
    let ok: Bool
    let proxyURL: String?
    let targetURL: String?
    let error: String?

    enum CodingKeys: String, CodingKey {
        case ok
        case proxyURL = "proxy_url"
        case targetURL = "target_url"
        case error
    }
}

enum TailnetError: LocalizedError {
    case unavailable
    case needsLogin
    case notRunning(String)
    case proxyError(String)

    var errorDescription: String? {
        switch self {
        case .unavailable:
            return "Built-in Tailnet is not bundled in this build."
        case .needsLogin:
            return "Sign in to Tailscale in the Built-in Tailnet section first."
        case .notRunning(let detail), .proxyError(let detail):
            return detail
        }
    }
}

@MainActor
final class TailnetManager: NSObject, ObservableObject, ASWebAuthenticationPresentationContextProviding {
    private static let enabledKey = "sumi.ios.tailnet.enabled"
    private static let logger = Logger(subsystem: "com.abcdlsj.sumi", category: "Tailnet")

    static var isAvailable: Bool {
        #if canImport(SumiTailnet)
        return true
        #else
        return false
        #endif
    }

    @Published var enabled: Bool
    @Published private(set) var status: TailnetStatus = .stopped
    @Published private(set) var authInProgress = false
    @Published private(set) var networkChangeToken = UUID()
    @Published private(set) var discoveredServers: [DiscoveredTailnetServer] = []
    @Published private(set) var discoveringServers = false
    @Published private(set) var discoveryCompletedToken = UUID()

    private var pollTask: Task<Void, Never>?
    private var discoverTask: Task<Void, Never>?
    private var authSession: ASWebAuthenticationSession?
    private var memWarningObserver: NSObjectProtocol?
    private let pathMonitor = NWPathMonitor()
    private let pathMonitorQueue = DispatchQueue(label: "com.abcdlsj.sumi.netpath", qos: .utility)
    private var lastNetworkSignature: String?
    private var loggedReadySummary = false

    override init() {
        self.enabled = UserDefaults.standard.bool(forKey: Self.enabledKey)
        super.init()

        memWarningObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: .main
        ) { _ in
            #if canImport(SumiTailnet)
            SumiTailnetFreeMemory()
            #endif
        }

        pathMonitor.pathUpdateHandler = { [weak self] path in
            let iface = path.availableInterfaces.map { "\($0.type)" }.sorted().joined(separator: ",")
            let gateways = path.gateways.map { "\($0)" }.sorted().joined(separator: ",")
            let sig = "\(path.status):\(iface):\(gateways):\(path.isExpensive)"
            Task { @MainActor [weak self] in
                guard let self else { return }
                let prev = self.lastNetworkSignature
                self.lastNetworkSignature = sig
                // Ignore the initial snapshot on launch; only react to real interface/gateway transitions.
                guard prev != nil, prev != sig, path.status == .satisfied else { return }
                await self.resumeAsync()
                self.networkChangeToken = UUID()
            }
        }
        pathMonitor.start(queue: pathMonitorQueue)

        if enabled && Self.isAvailable {
            start()
        }
    }

    deinit {
        pollTask?.cancel()
        discoverTask?.cancel()
        pathMonitor.cancel()
        if let observer = memWarningObserver {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    func setEnabled(_ on: Bool) {
        enabled = on
        UserDefaults.standard.set(on, forKey: Self.enabledKey)
        if on {
            start()
        } else {
            stop()
        }
    }

    func start() {
        guard Self.isAvailable else {
            status = TailnetStatus(
                state: "error",
                directReady: nil,
                selfIP: nil,
                dnsName: nil,
                tailnetName: nil,
                authURL: nil,
                proxyURL: nil,
                targetURL: nil,
                lastError: TailnetError.unavailable.localizedDescription,
                metrics: nil
            )
            return
        }
        guard status.state == "stopped" || status.state == "error" else {
            startPolling()
            return
        }

        loggedReadySummary = false
        status = TailnetStatus(
            state: "starting",
            directReady: nil,
            selfIP: status.selfIP,
            dnsName: status.dnsName,
            tailnetName: status.tailnetName,
            authURL: nil,
            proxyURL: status.proxyURL,
            targetURL: status.targetURL,
            lastError: nil,
            metrics: status.metrics
        )

        let stateDir = Self.stateDirectoryPath()
        let hostname = Self.deviceHostname()
        let systemProxy = Self.detectSystemHTTPProxy()

        Task {
            let next = await Task.detached(priority: .userInitiated) {
                Self.callSetSystemProxy(systemProxy)
                return Self.callStart(stateDir: stateDir, hostname: hostname)
            }.value
            self.applyStatus(next)
            self.startPolling()
        }
    }

    func stop() {
        pollTask?.cancel()
        pollTask = nil
        discoverTask?.cancel()
        discoverTask = nil
        discoveringServers = false
        discoveredServers = []
        authSession?.cancel()
        authSession = nil
        authInProgress = false
        loggedReadySummary = false
        status = .stopped

        Task.detached(priority: .utility) {
            Self.callStop()
        }
    }

    func logout() {
        pollTask?.cancel()
        pollTask = nil
        discoverTask?.cancel()
        discoverTask = nil
        discoveringServers = false
        discoveredServers = []
        authSession?.cancel()
        authSession = nil
        authInProgress = false
        loggedReadySummary = false
        enabled = false
        UserDefaults.standard.set(false, forKey: Self.enabledKey)
        status = .stopped

        Task.detached(priority: .userInitiated) {
            Self.callLogout()
        }
    }

    func refreshNow() {
        guard enabled, Self.isAvailable else { return }
        Task {
            let next = await Task.detached(priority: .utility) {
                Self.callStatus()
            }.value
            self.applyStatus(next)
        }
    }

    /// Evicts stale pooled sockets, updates system proxy settings, re-probes direct/tsnet
    /// paths, and ensures status polling is active when returning from background or switching networks.
    func handleForegroundResume() {
        Task {
            await resumeAsync()
        }
    }

    /// Async variant that completes the native SumiTailnetResume() call (including loopback listener
    /// rebinding and idle socket eviction) before callers trigger WKWebView resume or reload.
    func resumeAsync() async {
        guard enabled, Self.isAvailable else { return }
        if status.state == "stopped" || status.state == "error" {
            start()
            return
        }
        let proxy = Self.detectSystemHTTPProxy()
        let next = await Task.detached(priority: .userInitiated) {
            Self.callSetSystemProxy(proxy)
            return Self.callResume()
        }.value
        self.applyStatus(next)
        if self.pollTask == nil {
            self.startPolling()
        }
    }

    func signIn() {
        guard let raw = status.authURL, let url = URL(string: raw) else { return }
        authSession?.cancel()
        authInProgress = true

        let session = ASWebAuthenticationSession(url: url, callbackURLScheme: nil) { [weak self] _, _ in
            Task { @MainActor [weak self] in
                self?.authInProgress = false
                self?.authSession = nil
                self?.refreshNow()
            }
        }
        session.presentationContextProvider = self
        session.prefersEphemeralWebBrowserSession = false
        authSession = session
        if !session.start() {
            authInProgress = false
            authSession = nil
        }
    }

    func preconfigureTarget(_ targetURL: URL) {
        guard Self.isAvailable else { return }
        let raw = targetURL.absoluteString
        Task.detached(priority: .userInitiated) {
            _ = Self.callSetTarget(raw)
        }
    }

    /// Configures the upstream target and returns the local loopback proxy URL immediately
    /// without waiting for tsnet to reach Running, allowing WKWebView to render cached static
    /// assets in parallel while Direct Race and tsnet connect in the background.
    func setTargetOptimistic(_ targetURL: URL) async throws -> URL {
        guard Self.isAvailable else {
            throw TailnetError.unavailable
        }
        if !enabled {
            throw TailnetError.notRunning("Built-in Tailnet is turned off.")
        }
        if status.state == "stopped" || status.state == "error" {
            start()
        }

        let raw = targetURL.absoluteString
        let deadline = Date().addingTimeInterval(2.5)
        while Date() < deadline {
            let res = await Task.detached(priority: .userInitiated) {
                Self.callSetTarget(raw)
            }.value
            if !res.ok {
                throw TailnetError.proxyError(res.error ?? "Failed to configure Tailnet proxy.")
            }
            if let proxyStr = res.proxyURL, let proxyURL = URL(string: proxyStr) {
                return proxyURL
            }
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        throw TailnetError.proxyError("Local Tailnet proxy did not start in time.")
    }

    func setTarget(_ targetURL: URL) async throws -> URL {
        guard Self.isAvailable else {
            throw TailnetError.unavailable
        }
        // Register target immediately so Go can start Direct Race and prewarm WG/TLS as soon as ready.
        let raw = targetURL.absoluteString
        _ = await Task.detached(priority: .userInitiated) {
            Self.callSetTarget(raw)
        }.value

        try await waitUntilRunning(timeout: 15)

        let res = await Task.detached(priority: .userInitiated) {
            Self.callSetTarget(raw)
        }.value

        guard res.ok, let proxyStr = res.proxyURL, let proxyURL = URL(string: proxyStr) else {
            throw TailnetError.proxyError(res.error ?? "Failed to configure Tailnet proxy.")
        }
        refreshNow()
        return proxyURL
    }

    func waitUntilRunning(timeout: TimeInterval = 15) async throws {
        if !enabled {
            throw TailnetError.notRunning("Built-in Tailnet is turned off.")
        }
        if status.state == "stopped" || status.state == "error" {
            start()
        }

        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let remainingMs = max(250, Int32(deadline.timeIntervalSinceNow * 1000))
            let cur = await Task.detached(priority: .userInitiated) {
                Self.callWaitReady(timeoutMs: min(remainingMs, 5000))
            }.value
            applyStatus(cur)

            if cur.isReady {
                return
            }
            if cur.needsLogin {
                throw TailnetError.needsLogin
            }
            if cur.state == "error" {
                throw TailnetError.notRunning(cur.lastError ?? "Built-in Tailnet failed to start.")
            }
            if cur.state == "stopped" {
                // Start() may still be dispatching on another task; yield briefly before re-waiting.
                try? await Task.sleep(nanoseconds: 50_000_000)
            }
        }
        throw TailnetError.notRunning("Built-in Tailnet is still connecting. Try again in a moment.")
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        if let active = scenes.first(where: { $0.activationState == .foregroundActive }),
           let key = active.windows.first(where: { $0.isKeyWindow }) {
            return key
        }
        if let window = scenes.first?.windows.first {
            return window
        }
        return ASPresentationAnchor()
    }

    private func startPolling() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, self.enabled else { return }
                let wasRunning = self.status.isRunning
                let next = await Task.detached(priority: .utility) {
                    wasRunning ? Self.callStatus() : Self.callWaitReady(timeoutMs: 2500)
                }.value
                if Task.isCancelled { return }
                self.applyStatus(next)

                let intervalNs: UInt64 = next.isRunning ? 5_000_000_000 : 1_000_000_000
                try? await Task.sleep(nanoseconds: intervalNs)
            }
        }
    }

    func discoverServers(timeoutMs: Int32 = 3500) {
        guard enabled, Self.isAvailable, status.isRunning else { return }
        if discoveringServers { return }
        discoverTask?.cancel()
        discoveringServers = true
        discoverTask = Task { [weak self] in
            let res = await Task.detached(priority: .userInitiated) {
                Self.callDiscover(timeoutMs: timeoutMs)
            }.value
            guard let self, !Task.isCancelled, self.enabled else { return }
            self.discoveringServers = false
            if res.ok {
                self.discoveredServers = res.servers ?? []
            }
            self.discoveryCompletedToken = UUID()
        }
    }

    private func applyStatus(_ next: TailnetStatus) {
        let wasRunning = status.isRunning
        status = next
        if next.isRunning && authInProgress {
            // Auto-dismiss the Tailscale login sheet as soon as the node comes online.
            authSession?.cancel()
            authSession = nil
            authInProgress = false
        }
        if next.isRunning && !wasRunning {
            discoverServers()
        }
        if next.isReady && !loggedReadySummary, let summary = next.metricsSummary {
            loggedReadySummary = true
            Self.logger.info("[SumiTailnet] ready: \(summary, privacy: .public)")
        }
    }

    private static func stateDirectoryPath() -> String {
        let fm = FileManager.default
        let base = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.temporaryDirectory
        var dir = base.appendingPathComponent("sumi-tsnet", isDirectory: true)
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? dir.setResourceValues(values)
        return dir.path
    }

    private static func deviceHostname() -> String {
        let raw = UIDevice.current.name.lowercased()
        let mapped = raw.map { ch -> Character in
            if (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") {
                return ch
            }
            return "-"
        }
        let collapsed = String(mapped)
            .split(separator: "-")
            .joined(separator: "-")
        let trimmed = String(collapsed.prefix(32))
        return trimmed.isEmpty ? "sumi-ios" : "sumi-\(trimmed)"
    }

    private nonisolated static func detectSystemHTTPProxy() -> String {
        guard let settings = CFNetworkCopySystemProxySettings()?.takeRetainedValue() as? [String: Any] else {
            return ""
        }
        if let enabled = settings[kCFNetworkProxiesHTTPEnable as String] as? NSNumber,
           enabled.intValue != 0,
           let host = settings[kCFNetworkProxiesHTTPProxy as String] as? String,
           !host.isEmpty,
           let port = settings[kCFNetworkProxiesHTTPPort as String] as? Int,
           port > 0 {
            return "http://\(host):\(port)"
        }
        if let enabled = settings["HTTPSEnable"] as? NSNumber,
           enabled.intValue != 0,
           let host = settings["HTTPSProxy"] as? String,
           !host.isEmpty,
           let port = settings["HTTPSPort"] as? Int,
           port > 0 {
            return "http://\(host):\(port)"
        }
        return ""
    }

    // MARK: - C Bridge wrappers

    private nonisolated static func decodeCString<T: Decodable>(_ ptr: UnsafeMutablePointer<CChar>?, as type: T.Type) -> T? {
        guard let ptr else { return nil }
        defer {
            #if canImport(SumiTailnet)
            SumiTailnetFreeString(ptr)
            #endif
        }
        let str = String(cString: ptr)
        guard let data = str.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    private nonisolated static func callSetSystemProxy(_ proxyURL: String) {
        #if canImport(SumiTailnet)
        let ptr = proxyURL.withCString { proxyPtr in
            SumiTailnetSetSystemProxy(UnsafeMutablePointer(mutating: proxyPtr))
        }
        if let ptr {
            SumiTailnetFreeString(ptr)
        }
        #endif
    }

    private nonisolated static func callStart(stateDir: String, hostname: String) -> TailnetStatus {
        #if canImport(SumiTailnet)
        let ptr = stateDir.withCString { dirPtr in
            hostname.withCString { hostPtr in
                "".withCString { keyPtr in
                    SumiTailnetStart(
                        UnsafeMutablePointer(mutating: dirPtr),
                        UnsafeMutablePointer(mutating: hostPtr),
                        UnsafeMutablePointer(mutating: keyPtr)
                    )
                }
            }
        }
        return decodeCString(ptr, as: TailnetStatus.self) ?? .stopped
        #else
        return .stopped
        #endif
    }

    private nonisolated static func callStatus() -> TailnetStatus {
        #if canImport(SumiTailnet)
        return decodeCString(SumiTailnetStatus(), as: TailnetStatus.self) ?? .stopped
        #else
        return .stopped
        #endif
    }

    private nonisolated static func callResume() -> TailnetStatus {
        #if canImport(SumiTailnet)
        return decodeCString(SumiTailnetResume(), as: TailnetStatus.self) ?? .stopped
        #else
        return .stopped
        #endif
    }

    private nonisolated static func callWaitReady(timeoutMs: Int32) -> TailnetStatus {
        #if canImport(SumiTailnet)
        return decodeCString(SumiTailnetWaitReady(timeoutMs), as: TailnetStatus.self) ?? .stopped
        #else
        return .stopped
        #endif
    }

    private nonisolated static func callSetTarget(_ targetURL: String) -> TailnetTargetResponse {
        #if canImport(SumiTailnet)
        let ptr = targetURL.withCString { urlPtr in
            SumiTailnetSetTarget(UnsafeMutablePointer(mutating: urlPtr))
        }
        return decodeCString(ptr, as: TailnetTargetResponse.self)
            ?? TailnetTargetResponse(ok: false, proxyURL: nil, targetURL: nil, error: "Invalid proxy response")
        #else
        return TailnetTargetResponse(ok: false, proxyURL: nil, targetURL: nil, error: TailnetError.unavailable.localizedDescription)
        #endif
    }

    private nonisolated static func callDiscover(timeoutMs: Int32) -> TailnetDiscoverResponse {
        #if canImport(SumiTailnet)
        return decodeCString(SumiTailnetDiscover(timeoutMs), as: TailnetDiscoverResponse.self)
            ?? TailnetDiscoverResponse(ok: false, servers: nil, error: "Invalid discover response")
        #else
        return TailnetDiscoverResponse(ok: false, servers: nil, error: TailnetError.unavailable.localizedDescription)
        #endif
    }

    private nonisolated static func callStop() {
        #if canImport(SumiTailnet)
        if let ptr = SumiTailnetStop() {
            SumiTailnetFreeString(ptr)
        }
        #endif
    }

    private nonisolated static func callLogout() {
        #if canImport(SumiTailnet)
        if let ptr = SumiTailnetLogout() {
            SumiTailnetFreeString(ptr)
        }
        #endif
    }
}

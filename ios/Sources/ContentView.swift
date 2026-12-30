import SwiftUI

struct ContentView: View {
    @ObservedObject var store: ServerStore
    @ObservedObject var tailnet: TailnetManager
    let foregroundResumeToken: UUID
    @State private var showSwitcher = false
    @State private var webReady = false
    @State private var webError: WebLoadError?
    @State private var webReloadToken = UUID()
    @State private var webResumeToken = UUID()
    @State private var autoRetryCount = 0
    @State private var autoRetryTask: Task<Void, Never>?
    @State private var resumeTask: Task<Void, Never>?

    private static let maxAutoRetries = 2
    private static let autoRetryDelaysNs: [UInt64] = [
        800_000_000,
        1_600_000_000,
    ]

    private var showLaunchOverlay: Bool {
        guard store.activeURL != nil else { return false }
        if tailnet.enabled && tailnet.status.needsLogin {
            return true
        }
        if store.tailnetPrepError != nil || webError != nil {
            return true
        }
        return !webReady || store.webViewURL == nil
    }

    var body: some View {
        Group {
            if let displayURL = store.activeURL {
                ZStack {
                    // Mount WKWebView immediately so its WebContent process warms in parallel with Tailnet.
                    WebViewScreen(
                        loadURL: store.webViewURL,
                        displayURL: displayURL,
                        reloadToken: webReloadToken,
                        resumeToken: webResumeToken,
                        isReady: $webReady,
                        loadError: $webError,
                        onSwitchServer: { showSwitcher = true },
                        onReload: manualRetryConnection
                    )

                    if showLaunchOverlay {
                        LaunchOverlayView(
                            displayURL: displayURL,
                            store: store,
                            tailnet: tailnet,
                            webError: webError,
                            onRetry: manualRetryConnection,
                            onSwitchServer: { showSwitcher = true }
                        )
                        .transition(.opacity)
                        .zIndex(1)
                    }
                }
                .animation(.easeOut(duration: 0.22), value: showLaunchOverlay)
            } else {
                ConnectView(store: store, tailnet: tailnet)
            }
        }
        .sheet(isPresented: $showSwitcher) {
            ConnectView(store: store, tailnet: tailnet, isModal: true) {
                showSwitcher = false
            }
        }
        .onChange(of: store.activeURL) { _ in
            cancelAutoRetry()
            autoRetryCount = 0
            webReady = false
            webError = nil
        }
        .onChange(of: store.lastConnectedToken) { _ in
            cancelAutoRetry()
            autoRetryCount = 0
            webReady = false
            webError = nil
            webReloadToken = UUID()
        }
        .onChange(of: webReady) { ready in
            if ready {
                cancelAutoRetry()
                autoRetryCount = 0
            }
        }
        .onChange(of: webError) { err in
            guard let err, store.activeURL != nil else { return }
            handleWebLoadError(err)
        }
        .onChange(of: tailnet.enabled) { _ in
            cancelAutoRetry()
            autoRetryCount = 0
            webReady = false
            webError = nil
            store.prepareActiveConnectionIfNeeded()
        }
        .onChange(of: tailnet.status.proxyURL) { nextProxy in
            store.syncProxyURL(nextProxy)
        }
        .onChange(of: tailnet.status.isReady) { ready in
            guard ready, store.activeURL != nil else { return }
            store.syncProxyURL(tailnet.status.proxyURL)
            if store.webViewURL == nil {
                store.prepareActiveConnectionIfNeeded()
            } else if store.tailnetPrepError != nil || webError != nil || !webReady {
                cancelAutoRetry()
                autoRetryCount = 0
                store.tailnetPrepError = nil
                webError = nil
                webReady = false
                webReloadToken = UUID()
            } else if webReady {
                webResumeToken = UUID()
            }
        }
        .onChange(of: foregroundResumeToken) { _ in
            handleForegroundResume()
        }
        .onChange(of: tailnet.networkChangeToken) { _ in
            handleNetworkChange()
        }
    }

    private func cancelAutoRetry() {
        autoRetryTask?.cancel()
        autoRetryTask = nil
    }

    private func handleWebLoadError(_ error: WebLoadError) {
        // If Built-in Tailnet is still starting or recovering, keep the smooth connecting
        // state instead of flashing a red failure card; onChange(tailnet.status.isReady)
        // will reload automatically the moment the tunnel comes up.
        if tailnet.enabled && !tailnet.status.isReady {
            webError = nil
            return
        }
        guard error.autoRetryable else { return }
        guard autoRetryCount < Self.maxAutoRetries else { return }

        let delayNs = Self.autoRetryDelaysNs[min(autoRetryCount, Self.autoRetryDelaysNs.count - 1)]
        autoRetryCount += 1
        webError = nil
        cancelAutoRetry()
        autoRetryTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: delayNs)
            guard !Task.isCancelled, store.activeURL != nil, !webReady else { return }
            retryConnection()
        }
    }

    private func handleForegroundResume() {
        resumeTask?.cancel()
        resumeTask = Task { @MainActor in
            await tailnet.resumeAsync()
            guard !Task.isCancelled, store.activeURL != nil else { return }
            store.syncProxyURL(tailnet.status.proxyURL)

            if store.tailnetPrepError != nil || webError != nil || (tailnet.enabled && store.webViewURL == nil) {
                cancelAutoRetry()
                autoRetryCount = 0
                retryConnection()
            } else if !webReady {
                if !tailnet.enabled || tailnet.status.isReady {
                    webReloadToken = UUID()
                }
            } else {
                webResumeToken = UUID()
            }
        }
    }

    private func handleNetworkChange() {
        guard store.activeURL != nil else { return }
        store.syncProxyURL(tailnet.status.proxyURL)
        if store.tailnetPrepError != nil || webError != nil {
            cancelAutoRetry()
            autoRetryCount = 0
            retryConnection()
        } else if !webReady {
            if !tailnet.enabled || tailnet.status.isReady {
                webReloadToken = UUID()
            }
        } else {
            webResumeToken = UUID()
        }
    }

    private func manualRetryConnection() {
        cancelAutoRetry()
        autoRetryCount = 0
        retryConnection()
    }

    private func retryConnection() {
        webError = nil
        if tailnet.enabled && (store.webViewURL == nil || store.tailnetPrepError != nil) {
            store.prepareActiveConnectionIfNeeded()
            if store.webViewURL != nil {
                webReady = false
                webReloadToken = UUID()
            }
        } else {
            webReady = false
            webReloadToken = UUID()
        }
    }
}

private struct LaunchOverlayView: View {
    let displayURL: URL
    @ObservedObject var store: ServerStore
    @ObservedObject var tailnet: TailnetManager
    let webError: WebLoadError?
    let onRetry: () -> Void
    let onSwitchServer: () -> Void

    @State private var showSlowFallback = false
    @State private var pulseActive = false

    private var needsLogin: Bool {
        tailnet.enabled && tailnet.status.needsLogin
    }

    private var activeError: String? {
        if needsLogin { return nil }
        return store.tailnetPrepError ?? webError?.message
    }

    private var isConnecting: Bool {
        !needsLogin && activeError == nil
    }

    private var totalSteps: Int {
        tailnet.enabled ? 3 : 1
    }

    /// 0-based active step index during connecting.
    private var activeStepIndex: Int {
        if tailnet.enabled {
            if !tailnet.status.isReady { return 0 }
            if store.webViewURL == nil { return 1 }
            return 2
        }
        return 0
    }

    private var stepNames: [String] {
        tailnet.enabled ? ["Tailnet", "Server", "Workspace"] : ["Connecting"]
    }

    private var eyebrow: String {
        if needsLogin { return "TAILNET AUTH" }
        if activeError != nil { return "CONNECTION FAILED" }
        return "CONNECTING"
    }

    private var eyebrowColor: Color {
        if needsLogin { return SumiTheme.accent }
        if activeError != nil { return SumiTheme.danger }
        return SumiTheme.fgTertiary
    }

    private var headline: String {
        if needsLogin {
            return "Sign in to Tailscale"
        }
        if activeError != nil {
            return "Can't reach server"
        }
        if tailnet.enabled {
            if !tailnet.status.isReady {
                return "Starting Tailnet"
            }
            if store.webViewURL == nil {
                return "Connecting to server"
            }
            return "Opening workspace"
        }
        return "Opening workspace"
    }

    private var subtitle: String {
        if needsLogin {
            return tailnet.status.authURL == nil
                ? "Preparing your Tailscale sign-in link…"
                : "Authenticate this device to connect over your Tailnet."
        }
        if activeError != nil {
            return tailnet.enabled
                ? "Make sure your Sumi server is running and reachable on your Tailnet."
                : "Make sure the Sumi server is running and reachable from this network."
        }
        if tailnet.enabled {
            if !tailnet.status.isReady {
                return "Bringing up the encrypted tunnel for this device."
            }
            if store.webViewURL == nil {
                return "Tunnel is ready. Handshaking with your Sumi server."
            }
            return "Connection is ready. Loading your workspace."
        }
        return "Connecting to your Sumi server and loading the workspace."
    }

    private var normalizedErrorDetail: String? {
        guard let raw = activeError?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        // Avoid repeating the headline verbatim for generic NSURLErrorCannotConnectToHost text.
        if raw.caseInsensitiveCompare("Could not connect to the server.") == .orderedSame {
            return "Connection refused or host offline"
        }
        return raw
    }

    private var routeLabel: String {
        if tailnet.enabled {
            if tailnet.status.isDirectReady && !tailnet.status.isRunning {
                return "Direct (Tailnet standby)"
            }
            return "Built-in Tailnet"
        }
        return "Direct"
    }

    private var routeDotColor: Color {
        if needsLogin { return SumiTheme.accent }
        if activeError != nil { return SumiTheme.danger }
        if tailnet.enabled {
            return tailnet.status.isReady ? SumiTheme.online : SumiTheme.accent
        }
        return SumiTheme.accent
    }

    var body: some View {
        ZStack {
            SumiTheme.bg
                .ignoresSafeArea()

            VStack(alignment: .leading, spacing: 0) {
                // Top bar: brand mark left.
                HStack(spacing: 9) {
                    SumiBrandMark(size: 28)
                    Text("Sumi")
                        .font(SumiFont.ui(17, weight: .semibold))
                        .tracking(-0.2)
                        .foregroundStyle(SumiTheme.fg)
                }
                .padding(.top, 14)

                // Deliberate top-weighted rhythm instead of floating in empty space.
                VStack(alignment: .leading, spacing: 10) {
                    Text(eyebrow)
                        .font(SumiFont.mono(11.5))
                        .tracking(0.8)
                        .foregroundStyle(eyebrowColor)

                    Text(headline)
                        .font(SumiFont.ui(30, weight: .bold))
                        .tracking(-0.7)
                        .foregroundStyle(SumiTheme.fg)
                        .fixedSize(horizontal: false, vertical: true)
                        .contentTransition(.opacity)
                        .animation(.easeInOut(duration: 0.2), value: headline)

                    Text(subtitle)
                        .font(SumiFont.ui(15))
                        .lineSpacing(3)
                        .foregroundStyle(SumiTheme.fgSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, 2)
                }
                .padding(.top, 56)

                // Structured Sumi connection panel (matching ConnectView surface language).
                connectionPanel
                    .padding(.top, 28)

                Spacer(minLength: 24)

                // Clean bottom action bar.
                actionBar
                    .padding(.bottom, 16)
                    .animation(.easeInOut(duration: 0.25), value: showSlowFallback)
            }
            .padding(.horizontal, 22)
        }
        .onAppear {
            withAnimation(.easeInOut(duration: 1.0).repeatForever(autoreverses: true)) {
                pulseActive = true
            }
        }
        .task {
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            if !Task.isCancelled && isConnecting {
                showSlowFallback = true
            }
        }
    }

    private var connectionPanel: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Row 1: Server address
            HStack(alignment: .center, spacing: 12) {
                Text("SERVER")
                    .font(SumiFont.mono(11))
                    .tracking(0.6)
                    .foregroundStyle(SumiTheme.fgTertiary)
                    .frame(width: 58, alignment: .leading)

                Text(ServerStore.displayLabel(for: displayURL))
                    .font(SumiFont.mono(13))
                    .foregroundStyle(SumiTheme.fg)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 13)

            Rectangle()
                .fill(SumiTheme.line)
                .frame(height: 1)

            // Row 2: Route
            HStack(alignment: .center, spacing: 12) {
                Text("ROUTE")
                    .font(SumiFont.mono(11))
                    .tracking(0.6)
                    .foregroundStyle(SumiTheme.fgTertiary)
                    .frame(width: 58, alignment: .leading)

                Spacer(minLength: 8)

                HStack(spacing: 6) {
                    Circle()
                        .fill(routeDotColor)
                        .frame(width: 6.5, height: 6.5)
                    Text(routeLabel)
                        .font(SumiFont.ui(13.5, weight: .medium))
                        .foregroundStyle(SumiTheme.fg)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 13)

            Rectangle()
                .fill(SumiTheme.line)
                .frame(height: 1)

            // Row 3: Live step progress / error detail / auth status
            if isConnecting {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .center) {
                        Text(totalSteps > 1 ? "STEP \(activeStepIndex + 1) OF \(totalSteps)" : "STATUS")
                            .font(SumiFont.mono(11))
                            .tracking(0.6)
                            .foregroundStyle(SumiTheme.fgTertiary)

                        Spacer()

                        Text(stepNames[min(activeStepIndex, stepNames.count - 1)])
                            .font(SumiFont.ui(12.5, weight: .medium))
                            .foregroundStyle(SumiTheme.fgSecondary)
                    }

                    HStack(spacing: 5) {
                        ForEach(0..<totalSteps, id: \.self) { idx in
                            let isDone = idx < activeStepIndex
                            let isCurrent = idx == activeStepIndex
                            Capsule()
                                .fill(isDone || isCurrent ? SumiTheme.accent : SumiTheme.line)
                                .opacity(isCurrent ? (pulseActive ? 1.0 : 0.45) : 1.0)
                                .frame(height: 3)
                        }
                    }
                    .animation(.easeOut(duration: 0.3), value: activeStepIndex)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 13)
            } else if let detail = normalizedErrorDetail {
                VStack(alignment: .leading, spacing: 5) {
                    Text("DETAIL")
                        .font(SumiFont.mono(11))
                        .tracking(0.6)
                        .foregroundStyle(SumiTheme.danger)

                    Text(detail)
                        .font(SumiFont.mono(12.5))
                        .foregroundStyle(SumiTheme.danger)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 14)
                .padding(.vertical, 13)
                .background(SumiTheme.dangerSoft)
            } else if needsLogin {
                HStack(alignment: .center, spacing: 12) {
                    Text("STATUS")
                        .font(SumiFont.mono(11))
                        .tracking(0.6)
                        .foregroundStyle(SumiTheme.fgTertiary)
                        .frame(width: 58, alignment: .leading)

                    Spacer(minLength: 8)

                    if tailnet.status.authURL == nil {
                        ProgressView()
                            .controlSize(.small)
                            .tint(SumiTheme.accent)
                    } else {
                        Text("Sign-in required")
                            .font(SumiFont.ui(13.5, weight: .medium))
                            .foregroundStyle(SumiTheme.accent)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 13)
            }
        }
        .background(SumiTheme.panel, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(SumiTheme.line, lineWidth: 1)
        )
    }

    @ViewBuilder
    private var actionBar: some View {
        if !isConnecting {
            HStack(spacing: 10) {
                Button(action: onSwitchServer) {
                    Text("Switch server")
                        .font(SumiFont.ui(15.5, weight: .medium))
                        .foregroundStyle(SumiTheme.fg)
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(SumiTheme.panel, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .strokeBorder(SumiTheme.lineStrong, lineWidth: 1)
                        )
                }

                if needsLogin {
                    if tailnet.status.authURL != nil {
                        Button {
                            tailnet.signIn()
                        } label: {
                            HStack(spacing: 7) {
                                if tailnet.authInProgress {
                                    ProgressView()
                                        .tint(.white)
                                }
                                Text(tailnet.authInProgress ? "Signing in…" : "Sign in")
                                    .font(SumiFont.ui(15.5, weight: .semibold))
                            }
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .frame(height: 46)
                            .background(SumiTheme.accent, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                        .disabled(tailnet.authInProgress)
                    }
                } else {
                    Button(action: onRetry) {
                        Text("Retry")
                            .font(SumiFont.ui(15.5, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .frame(height: 46)
                            .background(SumiTheme.accent, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                }
            }
        } else if showSlowFallback {
            HStack(spacing: 10) {
                Button(action: onSwitchServer) {
                    Text("Switch server")
                        .font(SumiFont.ui(15, weight: .medium))
                        .foregroundStyle(SumiTheme.fgSecondary)
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(SumiTheme.panel, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .strokeBorder(SumiTheme.line, lineWidth: 1)
                        )
                }

                Button(action: onRetry) {
                    Text("Retry")
                        .font(SumiFont.ui(15, weight: .medium))
                        .foregroundStyle(SumiTheme.fg)
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(SumiTheme.panel, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .strokeBorder(SumiTheme.lineStrong, lineWidth: 1)
                        )
                }
            }
            .transition(.opacity)
        } else {
            Color.clear
                .frame(height: 46)
        }
    }
}

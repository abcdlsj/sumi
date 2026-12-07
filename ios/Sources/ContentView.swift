import SwiftUI

struct ContentView: View {
    @ObservedObject var store: ServerStore
    @ObservedObject var tailnet: TailnetManager
    @State private var showSwitcher = false
    @State private var webReady = false
    @State private var webError: String?
    @State private var webReloadToken = UUID()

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
                        isReady: $webReady,
                        loadError: $webError,
                        onSwitchServer: { showSwitcher = true },
                        onReload: retryConnection
                    )

                    if showLaunchOverlay {
                        LaunchOverlayView(
                            displayURL: displayURL,
                            store: store,
                            tailnet: tailnet,
                            webError: webError,
                            onRetry: retryConnection,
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
            webReady = false
            webError = nil
        }
        .onChange(of: tailnet.enabled) { _ in
            webReady = false
            webError = nil
            store.prepareActiveConnectionIfNeeded()
        }
        .onChange(of: tailnet.status.isRunning) { running in
            if running && store.activeURL != nil && store.webViewURL == nil {
                store.prepareActiveConnectionIfNeeded()
            }
        }
    }

    private func retryConnection() {
        webError = nil
        if tailnet.enabled && store.webViewURL == nil {
            store.prepareActiveConnectionIfNeeded()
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
    let webError: String?
    let onRetry: () -> Void
    let onSwitchServer: () -> Void

    @State private var pulse = false
    @State private var showSlowFallback = false

    private var needsLogin: Bool {
        tailnet.enabled && tailnet.status.needsLogin
    }

    private var activeError: String? {
        if needsLogin { return nil }
        return store.tailnetPrepError ?? webError
    }

    private var isConnecting: Bool {
        !needsLogin && activeError == nil
    }

    private var stageProgress: CGFloat {
        if !isConnecting { return 0 }
        if tailnet.enabled && !tailnet.status.isRunning {
            return 0.36
        }
        if store.webViewURL == nil {
            return 0.64
        }
        return 0.86
    }

    private var stageLabel: String {
        if needsLogin {
            return tailnet.status.authURL == nil
                ? "Preparing Tailscale sign-in…"
                : "Sign in to connect via Built-in Tailnet"
        }
        if let activeError {
            return activeError
        }
        if tailnet.enabled && !tailnet.status.isRunning {
            return "Starting Built-in Tailnet…"
        }
        if store.webViewURL == nil {
            return "Connecting to server…"
        }
        return "Loading workspace…"
    }

    private var headline: String {
        if needsLogin {
            return "Tailscale sign-in required"
        }
        if activeError != nil {
            return "Couldn't reach server"
        }
        return "Sumi"
    }

    private var dotColor: Color {
        if activeError != nil { return SumiTheme.danger }
        if needsLogin { return SumiTheme.accent }
        if store.webViewURL != nil { return SumiTheme.online }
        return SumiTheme.accent
    }

    var body: some View {
        ZStack {
            SumiTheme.bg
                .ignoresSafeArea()

            VStack(spacing: 0) {
                Spacer(minLength: 40)

                VStack(spacing: 18) {
                    ZStack {
                        if isConnecting {
                            RoundedRectangle(cornerRadius: 15, style: .continuous)
                                .stroke(SumiTheme.accent.opacity(pulse ? 0.0 : 0.24), lineWidth: 1.5)
                                .frame(width: 56, height: 56)
                                .scaleEffect(pulse ? 1.24 : 1.0)
                                .animation(
                                    .easeOut(duration: 1.8).repeatForever(autoreverses: false),
                                    value: pulse
                                )
                        }

                        SumiBrandMark(size: 52)
                    }

                    VStack(spacing: 10) {
                        Text(headline)
                            .font(.system(size: isConnecting ? 22 : 20, weight: .bold))
                            .tracking(-0.4)
                            .foregroundStyle(SumiTheme.fg)

                        HStack(spacing: 7) {
                            Circle()
                                .fill(dotColor)
                                .frame(width: 7, height: 7)
                                .opacity(isConnecting ? (pulse ? 0.45 : 1.0) : 1.0)
                                .animation(
                                    isConnecting
                                        ? .easeInOut(duration: 1.0).repeatForever(autoreverses: true)
                                        : .default,
                                    value: pulse
                                )

                            Text(ServerStore.displayLabel(for: displayURL))
                                .font(.system(size: 12.5, weight: .medium, design: .monospaced))
                                .foregroundStyle(SumiTheme.fgSecondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(SumiTheme.panel, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(SumiTheme.line, lineWidth: 1)
                        )
                    }

                    VStack(spacing: 10) {
                        Text(stageLabel)
                            .font(.system(size: 13.5))
                            .foregroundStyle(activeError != nil ? SumiTheme.danger : SumiTheme.fgSecondary)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 32)
                            .contentTransition(.opacity)
                            .animation(.easeInOut(duration: 0.2), value: stageLabel)

                        if isConnecting {
                            GeometryReader { geo in
                                ZStack(alignment: .leading) {
                                    Capsule()
                                        .fill(SumiTheme.line)
                                        .frame(height: 2.5)

                                    Capsule()
                                        .fill(SumiTheme.accent)
                                        .frame(width: max(18, geo.size.width * stageProgress), height: 2.5)
                                        .animation(.easeOut(duration: 0.35), value: stageProgress)
                                }
                            }
                            .frame(width: 136, height: 3)
                        } else if needsLogin && tailnet.status.authURL == nil {
                            ProgressView()
                                .tint(SumiTheme.accent)
                                .padding(.top, 2)
                        }
                    }

                    if !isConnecting {
                        HStack(spacing: 10) {
                            if needsLogin, tailnet.status.authURL != nil {
                                Button {
                                    tailnet.signIn()
                                } label: {
                                    HStack(spacing: 8) {
                                        if tailnet.authInProgress {
                                            ProgressView()
                                                .tint(.white)
                                        }
                                        Text(tailnet.authInProgress ? "Signing in…" : "Sign in to Tailscale")
                                            .font(.system(size: 15, weight: .semibold))
                                    }
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 20)
                                    .frame(height: 44)
                                    .background(SumiTheme.accent, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                }
                                .disabled(tailnet.authInProgress)
                            } else if !needsLogin {
                                Button(action: onRetry) {
                                    Text("Retry")
                                        .font(.system(size: 15, weight: .semibold))
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 22)
                                        .frame(height: 44)
                                        .background(SumiTheme.accent, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                }
                            }

                            Button(action: onSwitchServer) {
                                Text("Switch Server")
                                    .font(.system(size: 15, weight: .medium))
                                    .foregroundStyle(SumiTheme.fg)
                                    .padding(.horizontal, 18)
                                    .frame(height: 44)
                                    .background(SumiTheme.panel, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .strokeBorder(SumiTheme.lineStrong, lineWidth: 1)
                                    )
                            }
                        }
                        .padding(.top, 8)
                    }
                }

                Spacer(minLength: 40)

                Group {
                    if isConnecting && showSlowFallback {
                        Button(action: onSwitchServer) {
                            Text("Switch server")
                                .font(.system(size: 13.5, weight: .medium))
                                .foregroundStyle(SumiTheme.fgSecondary)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 8)
                        }
                        .transition(.opacity)
                    } else {
                        Color.clear
                            .frame(height: 36)
                    }
                }
                .padding(.bottom, 20)
                .animation(.easeInOut(duration: 0.25), value: showSlowFallback)
            }
        }
        .onAppear {
            pulse = true
        }
        .task {
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            if !Task.isCancelled && isConnecting {
                showSlowFallback = true
            }
        }
    }
}

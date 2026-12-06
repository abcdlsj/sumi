import SwiftUI

struct ContentView: View {
    @ObservedObject var store: ServerStore
    @ObservedObject var tailnet: TailnetManager
    @State private var showSwitcher = false

    var body: some View {
        Group {
            if let displayURL = store.activeURL {
                if let loadURL = store.webViewURL {
                    WebViewScreen(loadURL: loadURL, displayURL: displayURL) {
                        showSwitcher = true
                    }
                } else {
                    tailnetPendingView(for: displayURL)
                }
            } else {
                ConnectView(store: store, tailnet: tailnet)
            }
        }
        .sheet(isPresented: $showSwitcher) {
            ConnectView(store: store, tailnet: tailnet, isModal: true) {
                showSwitcher = false
            }
        }
        .onChange(of: tailnet.enabled) { _ in
            store.prepareActiveConnectionIfNeeded()
        }
        .onChange(of: tailnet.status.isRunning) { running in
            if running && store.activeURL != nil && store.webViewURL == nil {
                store.prepareActiveConnectionIfNeeded()
            }
        }
    }

    private func tailnetPendingView(for displayURL: URL) -> some View {
        VStack(spacing: 16) {
            SumiBrandMark(size: 46)

            VStack(spacing: 6) {
                Text(tailnet.status.needsLogin ? "Tailscale sign-in required" : "Connecting Built-in Tailnet…")
                    .font(.system(size: 20, weight: .semibold))
                    .foregroundStyle(SumiTheme.fg)

                Text(ServerStore.displayLabel(for: displayURL))
                    .font(.system(size: 13, design: .monospaced))
                    .foregroundStyle(SumiTheme.fgSecondary)

                if let err = store.tailnetPrepError, !tailnet.status.needsLogin {
                    Text(err)
                        .font(.system(size: 14))
                        .foregroundStyle(SumiTheme.fgSecondary)
                        .multilineTextAlignment(.center)
                        .padding(.top, 4)
                        .padding(.horizontal, 28)
                }
            }

            if store.preparingTailnet && !tailnet.status.needsLogin {
                ProgressView()
                    .tint(SumiTheme.accent)
                    .padding(.top, 4)
            }

            HStack(spacing: 10) {
                if tailnet.status.needsLogin, tailnet.status.authURL != nil {
                    Button {
                        tailnet.signIn()
                    } label: {
                        Text(tailnet.authInProgress ? "Signing in…" : "Sign in to Tailscale")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 20)
                            .frame(height: 44)
                            .background(SumiTheme.accent, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .disabled(tailnet.authInProgress)
                } else if !store.preparingTailnet {
                    Button {
                        store.prepareActiveConnectionIfNeeded()
                    } label: {
                        Text("Retry")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 20)
                            .frame(height: 44)
                            .background(SumiTheme.accent, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                }

                Button {
                    showSwitcher = true
                } label: {
                    Text("Settings")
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
            .padding(.top, 6)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(SumiTheme.bg.ignoresSafeArea())
    }
}

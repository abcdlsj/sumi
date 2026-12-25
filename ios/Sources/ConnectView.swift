import SwiftUI
import UIKit

enum SumiTheme {
    static let bg = Color(UIColor { t in
        t.userInterfaceStyle == .dark
            ? UIColor(red: 0x15 / 255.0, green: 0x15 / 255.0, blue: 0x14 / 255.0, alpha: 1)
            : UIColor(red: 0xF0 / 255.0, green: 0xEE / 255.0, blue: 0xE8 / 255.0, alpha: 1)
    })

    static let panel = Color(UIColor { t in
        t.userInterfaceStyle == .dark
            ? UIColor(red: 0x1D / 255.0, green: 0x1D / 255.0, blue: 0x1B / 255.0, alpha: 1)
            : UIColor.white
    })

    static let subtle = Color(UIColor { t in
        t.userInterfaceStyle == .dark
            ? UIColor(red: 0x26 / 255.0, green: 0x26 / 255.0, blue: 0x24 / 255.0, alpha: 1)
            : UIColor(red: 0xF0 / 255.0, green: 0xEF / 255.0, blue: 0xEA / 255.0, alpha: 1)
    })

    static let line = Color(UIColor { t in
        t.userInterfaceStyle == .dark
            ? UIColor(red: 0xFA / 255.0, green: 0xFA / 255.0, blue: 0xF5 / 255.0, alpha: 0.11)
            : UIColor(red: 0x17 / 255.0, green: 0x15 / 255.0, blue: 0x15 / 255.0, alpha: 0.13)
    })

    static let lineStrong = Color(UIColor { t in
        t.userInterfaceStyle == .dark
            ? UIColor(red: 0xFA / 255.0, green: 0xFA / 255.0, blue: 0xF5 / 255.0, alpha: 0.22)
            : UIColor(red: 0x17 / 255.0, green: 0x15 / 255.0, blue: 0x15 / 255.0, alpha: 0.24)
    })

    static let fg = Color(UIColor { t in
        t.userInterfaceStyle == .dark
            ? UIColor(red: 0xE6 / 255.0, green: 0xE6 / 255.0, blue: 0xE2 / 255.0, alpha: 1)
            : UIColor(red: 0x17 / 255.0, green: 0x15 / 255.0, blue: 0x15 / 255.0, alpha: 1)
    })

    static let fgSecondary = Color(UIColor { t in
        t.userInterfaceStyle == .dark
            ? UIColor(red: 0xE6 / 255.0, green: 0xE6 / 255.0, blue: 0xE2 / 255.0, alpha: 0.64)
            : UIColor(red: 0x17 / 255.0, green: 0x15 / 255.0, blue: 0x15 / 255.0, alpha: 0.60)
    })

    static let fgTertiary = Color(UIColor { t in
        t.userInterfaceStyle == .dark
            ? UIColor(red: 0xE6 / 255.0, green: 0xE6 / 255.0, blue: 0xE2 / 255.0, alpha: 0.44)
            : UIColor(red: 0x17 / 255.0, green: 0x15 / 255.0, blue: 0x15 / 255.0, alpha: 0.44)
    })

    static let accent = Color(red: 0xF0 / 255.0, green: 0x60 / 255.0, blue: 0x2F / 255.0)
    static let accentSoft = Color(UIColor { t in
        t.userInterfaceStyle == .dark
            ? UIColor(red: 0xF0 / 255.0, green: 0x60 / 255.0, blue: 0x2F / 255.0, alpha: 0.16)
            : UIColor(red: 0xFD / 255.0, green: 0xE8 / 255.0, blue: 0xDF / 255.0, alpha: 1)
    })

    static let online = Color(UIColor { t in
        t.userInterfaceStyle == .dark
            ? UIColor(red: 0x86 / 255.0, green: 0xD3 / 255.0, blue: 0x47 / 255.0, alpha: 1)
            : UIColor(red: 0x2F / 255.0, green: 0x7D / 255.0, blue: 0x14 / 255.0, alpha: 1)
    })

    static let danger = Color(UIColor { t in
        t.userInterfaceStyle == .dark
            ? UIColor(red: 0xF2 / 255.0, green: 0x78 / 255.0, blue: 0x4B / 255.0, alpha: 1)
            : UIColor(red: 0xCF / 255.0, green: 0x3A / 255.0, blue: 0x1C / 255.0, alpha: 1)
    })

    static let dangerSoft = Color(UIColor { t in
        t.userInterfaceStyle == .dark
            ? UIColor(red: 0xF2 / 255.0, green: 0x78 / 255.0, blue: 0x4B / 255.0, alpha: 0.14)
            : UIColor(red: 0xFD / 255.0, green: 0xEB / 255.0, blue: 0xE5 / 255.0, alpha: 1)
    })
}

enum SumiFont {
    static func ui(_ size: CGFloat, weight: Font.Weight = .regular) -> Font {
        let psName: String
        switch weight {
        case .bold, .heavy, .black:
            psName = "SpaceGrotesk-Light_Bold"
        case .semibold:
            psName = "SpaceGrotesk-Light_Medium"
        case .medium:
            psName = "SpaceGrotesk-Light_Medium"
        case .light, .ultraLight, .thin:
            psName = "SpaceGrotesk-Light"
        default:
            psName = "SpaceGrotesk-Light_Regular"
        }
        if weight == .semibold {
            return Font.custom("Space Grotesk", size: size).weight(.semibold)
        }
        return Font.custom(psName, size: size)
    }

    static func mono(_ size: CGFloat, weight: Font.Weight = .regular) -> Font {
        switch weight {
        case .semibold, .bold, .heavy, .black:
            return Font.custom("SpaceMono-Bold", size: size)
        default:
            return Font.custom("SpaceMono-Regular", size: size)
        }
    }
}

struct SumiBrandMark: View {
    var size: CGFloat = 38

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
                .fill(
                    RadialGradient(
                        colors: [
                            Color(red: 1.0, green: 0.506, blue: 0.322),
                            Color(red: 0.941, green: 0.376, blue: 0.180),
                            Color(red: 0.831, green: 0.259, blue: 0.102),
                        ],
                        center: UnitPoint(x: 0.28, y: 0.16),
                        startRadius: 0,
                        endRadius: size * 0.95
                    )
                )

            // Two interlocking Sumi dialogue slabs (Human rounded + Agent architectural).
            ZStack {
                RoundedRectangle(cornerRadius: size * 0.13, style: .continuous)
                    .fill(Color(red: 1.0, green: 0.984, blue: 0.957))
                    .frame(width: size * 0.42, height: size * 0.28)
                    .offset(x: -size * 0.11, y: -size * 0.12)

                RoundedRectangle(cornerRadius: size * 0.09, style: .continuous)
                    .fill(Color(red: 0.98, green: 0.91, blue: 0.88))
                    .frame(width: size * 0.36, height: size * 0.27)
                    .offset(x: size * 0.12, y: size * 0.13)
            }
            .rotationEffect(.degrees(-8))
        }
        .frame(width: size, height: size)
        .overlay(
            RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
                .strokeBorder(Color.white.opacity(0.22), lineWidth: 0.75)
        )
    }
}

struct ConnectView: View {
    @ObservedObject var store: ServerStore
    @ObservedObject var tailnet: TailnetManager
    var isModal: Bool = false
    var onDismiss: (() -> Void)?

    @State private var inputURL: String = ""
    @State private var connectingTarget: String?
    @State private var pendingTarget: (candidate: String, targetKey: String)?
    @State private var didAutoConnectDiscovered = false
    @State private var errorMessage: String?
    @FocusState private var fieldFocused: Bool

    private var busy: Bool { connectingTarget != nil }

    private var unlistedDiscoveredServers: [DiscoveredTailnetServer] {
        let recentSet = Set(store.recentServers)
        return tailnet.discoveredServers.filter { !recentSet.contains($0.url) }
    }

    var body: some View {
        NavigationStack {
            ZStack {
                SumiTheme.bg
                    .ignoresSafeArea()

                ScrollView {
                    VStack(alignment: .leading, spacing: 24) {
                        header
                        tailnetSection
                        if tailnet.enabled && tailnet.status.isRunning && (tailnet.discoveringServers || !unlistedDiscoveredServers.isEmpty) {
                            discoveredSection
                        }
                        if !store.recentServers.isEmpty {
                            recentSection
                        }
                        connectCard
                    }
                    .padding(.horizontal, 20)
                    .padding(.top, isModal ? 12 : 40)
                    .padding(.bottom, 36)
                }
                .scrollDismissesKeyboard(.interactively)
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if isModal {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Close") { onDismiss?() }
                            .foregroundStyle(SumiTheme.fg)
                    }
                }
            }
            .onAppear {
                if inputURL.isEmpty && store.recentServers.isEmpty {
                    inputURL = store.activeURL?.absoluteString ?? ""
                }
                if tailnet.enabled && tailnet.status.isRunning {
                    if tailnet.discoveredServers.isEmpty {
                        tailnet.discoverServers()
                    } else {
                        autoConnectDiscoveredIfNeeded()
                    }
                }
            }
            .onChange(of: tailnet.discoveryCompletedToken) { _ in
                autoConnectDiscoveredIfNeeded()
            }
            .onChange(of: tailnet.status.isRunning) { running in
                guard running, tailnet.enabled, !busy else { return }
                if let pending = pendingTarget {
                    pendingTarget = nil
                    connect(to: pending.candidate, targetKey: pending.targetKey)
                    return
                }
                if fieldFocused {
                    return
                }
                let trimmedInput = inputURL.trimmingCharacters(in: .whitespacesAndNewlines)
                if isModal, let active = store.activeURL, trimmedInput.isEmpty {
                    connect(to: active.absoluteString, targetKey: active.absoluteString)
                    return
                }
                if !isModal {
                    if !trimmedInput.isEmpty {
                        connect(to: trimmedInput, targetKey: "custom")
                    } else if let recent = store.recentServers.first {
                        connect(to: recent, targetKey: recent)
                    }
                }
            }
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 11) {
                SumiBrandMark(size: 38)
                VStack(alignment: .leading, spacing: 1) {
                    Text("Sumi")
                        .font(SumiFont.ui(20, weight: .semibold))
                        .foregroundStyle(SumiTheme.fg)
                    if let active = store.activeURL, isModal {
                        Text(ServerStore.displayLabel(for: active))
                            .font(SumiFont.mono(12))
                            .foregroundStyle(SumiTheme.fgSecondary)
                            .lineLimit(1)
                    }
                }
            }

            VStack(alignment: .leading, spacing: 5) {
                Text(isModal ? "Switch server" : "Connect to a server")
                    .font(SumiFont.ui(26, weight: .bold))
                    .tracking(-0.4)
                    .foregroundStyle(SumiTheme.fg)

                Text("Use HTTPS, Tailscale MagicDNS, or a LAN address.")
                    .font(SumiFont.ui(15))
                    .foregroundStyle(SumiTheme.fgSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.top, 2)
        }
    }

    private var tailnetSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("BUILT-IN TAILNET")
                .font(SumiFont.mono(11.5))
                .tracking(0.6)
                .foregroundStyle(SumiTheme.fgTertiary)
                .padding(.leading, 2)

            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Built-in Tailnet")
                            .font(SumiFont.ui(15.5, weight: .semibold))
                            .foregroundStyle(SumiTheme.fg)
                        Text("Connect directly via Tailscale without using iOS VPN.")
                            .font(SumiFont.ui(13))
                            .foregroundStyle(SumiTheme.fgSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    Spacer(minLength: 8)

                    Toggle("", isOn: Binding(
                        get: { tailnet.enabled },
                        set: { tailnet.setEnabled($0) }
                    ))
                    .labelsHidden()
                    .tint(SumiTheme.accent)
                    .disabled(!TailnetManager.isAvailable)
                }

                if tailnet.enabled {
                    Rectangle()
                        .fill(SumiTheme.line)
                        .frame(height: 1)

                    HStack(spacing: 8) {
                        Circle()
                            .fill(tailnetDotColor)
                            .frame(width: 8, height: 8)

                        VStack(alignment: .leading, spacing: 2) {
                            Text(tailnetStatusTitle)
                                .font(SumiFont.ui(13.5, weight: .medium))
                                .foregroundStyle(SumiTheme.fg)

                            if let detail = tailnetStatusSubtitle {
                                Text(detail)
                                    .font(SumiFont.mono(12))
                                    .foregroundStyle(SumiTheme.fgSecondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }

                            if let metricsLine = tailnet.status.metricsSummary {
                                Text(metricsLine)
                                    .font(SumiFont.mono(11))
                                    .foregroundStyle(SumiTheme.fgTertiary)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                            }
                        }

                        Spacer(minLength: 6)

                        if tailnet.status.isStarting || (tailnet.status.needsLogin && tailnet.status.authURL == nil) {
                            ProgressView()
                                .tint(SumiTheme.accent)
                        } else if tailnet.status.isRunning {
                            Button("Sign out") {
                                tailnet.logout()
                            }
                            .font(SumiFont.ui(12.5, weight: .medium))
                            .foregroundStyle(SumiTheme.fgSecondary)
                            .buttonStyle(.plain)
                        }
                    }

                    if tailnet.status.needsLogin, tailnet.status.authURL != nil {
                        Button {
                            tailnet.signIn()
                        } label: {
                            HStack(spacing: 8) {
                                if tailnet.authInProgress {
                                    ProgressView()
                                        .tint(.white)
                                }
                                Text(tailnet.authInProgress ? "Signing in…" : "Sign in to Tailscale")
                                    .font(SumiFont.ui(14.5, weight: .semibold))
                            }
                            .frame(maxWidth: .infinity)
                            .frame(height: 40)
                            .background(SumiTheme.accent, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                            .foregroundStyle(.white)
                        }
                        .disabled(tailnet.authInProgress)
                    }

                    if let err = tailnet.status.lastError, !err.isEmpty {
                        Text(err)
                            .font(SumiFont.ui(12.5))
                            .foregroundStyle(SumiTheme.danger)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                } else if !TailnetManager.isAvailable {
                    Text("Run `make ios-tailnet` to bundle the embedded Tailnet framework.")
                        .font(SumiFont.mono(12))
                        .foregroundStyle(SumiTheme.fgSecondary)
                }
            }
            .padding(14)
            .background(SumiTheme.panel, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(SumiTheme.line, lineWidth: 1)
            )
        }
    }

    private var tailnetDotColor: Color {
        if tailnet.status.isRunning { return SumiTheme.online }
        if tailnet.status.needsLogin || tailnet.status.isStarting { return SumiTheme.accent }
        if tailnet.status.state == "error" { return SumiTheme.danger }
        return SumiTheme.lineStrong
    }

    private var tailnetStatusTitle: String {
        switch tailnet.status.state {
        case "running":
            return "Connected"
        case "needs_login":
            return tailnet.status.authURL == nil ? "Fetching login URL…" : "Sign in required"
        case "starting":
            return "Starting Tailnet…"
        case "error":
            return "Tailnet error"
        default:
            return "Disconnected"
        }
    }

    private var tailnetStatusSubtitle: String? {
        if tailnet.status.isRunning {
            let parts = [tailnet.status.selfIP, tailnet.status.dnsName].compactMap { $0 }.filter { !$0.isEmpty }
            return parts.isEmpty ? nil : parts.joined(separator: " · ")
        }
        return nil
    }

    private var discoveredSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("TAILNET SERVERS")
                    .font(SumiFont.mono(11.5))
                    .tracking(0.6)
                    .foregroundStyle(SumiTheme.fgTertiary)
                    .padding(.leading, 2)

                Spacer()

                if !tailnet.discoveringServers {
                    Button("Refresh") {
                        didAutoConnectDiscovered = false
                        tailnet.discoverServers()
                    }
                    .font(SumiFont.ui(12, weight: .medium))
                    .foregroundStyle(SumiTheme.fgSecondary)
                    .buttonStyle(.plain)
                    .disabled(busy)
                }
            }

            VStack(spacing: 0) {
                if tailnet.discoveringServers && unlistedDiscoveredServers.isEmpty {
                    HStack(spacing: 10) {
                        ProgressView()
                            .controlSize(.small)
                            .tint(SumiTheme.accent)
                        Text("Searching Tailnet for Sumi servers…")
                            .font(SumiFont.ui(14))
                            .foregroundStyle(SumiTheme.fgSecondary)
                        Spacer()
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 14)
                } else {
                    ForEach(Array(unlistedDiscoveredServers.enumerated()), id: \.element.id) { idx, srv in
                        let parsed = URL(string: srv.url)
                        let scheme = parsed?.scheme?.uppercased()

                        Button {
                            connect(to: srv.url, targetKey: srv.url)
                        } label: {
                            HStack(spacing: 12) {
                                Circle()
                                    .fill(SumiTheme.online)
                                    .frame(width: 8, height: 8)

                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(srv.host)
                                            .font(SumiFont.ui(15.5, weight: .semibold))
                                            .foregroundStyle(SumiTheme.fg)
                                            .lineLimit(1)
                                            .truncationMode(.middle)

                                        if let scheme, scheme == "HTTPS" || scheme == "HTTP" {
                                            Text(scheme)
                                                .font(SumiFont.mono(10))
                                                .foregroundStyle(SumiTheme.fgSecondary)
                                                .padding(.horizontal, 5)
                                                .padding(.vertical, 2)
                                                .background(SumiTheme.subtle, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                                        }
                                    }

                                    Text(srv.url)
                                        .font(SumiFont.mono(12))
                                        .foregroundStyle(SumiTheme.fgSecondary)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }

                                Spacer(minLength: 4)

                                if connectingTarget == srv.url {
                                    ProgressView()
                                        .tint(SumiTheme.accent)
                                } else {
                                    Image(systemName: "arrow.right")
                                        .font(.system(size: 12, weight: .semibold))
                                        .foregroundStyle(SumiTheme.fgTertiary)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(busy)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 13)

                        if idx < unlistedDiscoveredServers.count - 1 {
                            Rectangle()
                                .fill(SumiTheme.line)
                                .frame(height: 1)
                                .padding(.leading, 34)
                        }
                    }
                }
            }
            .background(SumiTheme.panel, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(SumiTheme.line, lineWidth: 1)
            )
        }
    }

    private func autoConnectDiscoveredIfNeeded() {
        guard !isModal,
              !didAutoConnectDiscovered,
              !busy,
              !fieldFocused,
              tailnet.enabled,
              tailnet.status.isRunning,
              store.activeURL == nil,
              store.recentServers.isEmpty,
              inputURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              tailnet.discoveredServers.count == 1,
              let only = tailnet.discoveredServers.first else {
            return
        }
        didAutoConnectDiscovered = true
        connect(to: only.url, targetKey: only.url)
    }

    private var recentSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("SERVERS")
                .font(SumiFont.mono(11.5))
                .tracking(0.6)
                .foregroundStyle(SumiTheme.fgTertiary)
                .padding(.leading, 2)

            VStack(spacing: 0) {
                ForEach(Array(store.recentServers.enumerated()), id: \.element) { idx, raw in
                    let isActive = store.activeURL?.absoluteString == raw
                    let parsed = URL(string: raw)
                    let hostLabel = parsed.map(ServerStore.displayLabel(for:)) ?? raw
                    let scheme = parsed?.scheme?.uppercased()

                    HStack(spacing: 12) {
                        Button {
                            connect(to: raw, targetKey: raw)
                        } label: {
                            HStack(spacing: 12) {
                                Circle()
                                    .fill(isActive ? SumiTheme.online : SumiTheme.lineStrong)
                                    .frame(width: 8, height: 8)

                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(hostLabel)
                                            .font(SumiFont.ui(15.5, weight: .semibold))
                                            .foregroundStyle(SumiTheme.fg)
                                            .lineLimit(1)
                                            .truncationMode(.middle)

                                        if let scheme, scheme == "HTTPS" || scheme == "HTTP" {
                                            Text(scheme)
                                                .font(SumiFont.mono(10))
                                                .foregroundStyle(SumiTheme.fgSecondary)
                                                .padding(.horizontal, 5)
                                                .padding(.vertical, 2)
                                                .background(SumiTheme.subtle, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                                        }
                                    }

                                    Text(raw)
                                        .font(SumiFont.mono(12))
                                        .foregroundStyle(SumiTheme.fgSecondary)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }

                                Spacer(minLength: 4)

                                if connectingTarget == raw {
                                    ProgressView()
                                        .tint(SumiTheme.accent)
                                } else if isActive {
                                    Text("Active")
                                        .font(SumiFont.ui(12.5, weight: .medium))
                                        .foregroundStyle(SumiTheme.online)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(busy)

                        if !isActive {
                            Button {
                                store.removeRecent(raw)
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(SumiTheme.fgTertiary)
                                    .frame(width: 30, height: 30)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .disabled(busy)
                            .accessibilityLabel("Remove \(hostLabel)")
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 13)

                    if idx < store.recentServers.count - 1 {
                        Rectangle()
                            .fill(SumiTheme.line)
                            .frame(height: 1)
                            .padding(.leading, 34)
                    }
                }
            }
            .background(SumiTheme.panel, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(SumiTheme.line, lineWidth: 1)
            )
        }
    }

    private var connectCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(store.recentServers.isEmpty ? "SERVER ADDRESS" : "CONNECT TO ANOTHER SERVER")
                .font(SumiFont.mono(11.5))
                .tracking(0.6)
                .foregroundStyle(SumiTheme.fgTertiary)
                .padding(.leading, 2)

            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 10) {
                    TextField(text: $inputURL, prompt: Text(verbatim: "https://sumi.example.com").foregroundColor(SumiTheme.fgTertiary)) {
                        Text("Server URL")
                    }
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.go)
                    .font(SumiFont.mono(14.5))
                    .foregroundStyle(SumiTheme.fg)
                    .focused($fieldFocused)
                    .onSubmit {
                        connect(to: inputURL, targetKey: "custom")
                    }

                    if !inputURL.isEmpty {
                        Button {
                            inputURL = ""
                            pendingTarget = nil
                            errorMessage = nil
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 16))
                                .foregroundStyle(SumiTheme.fgTertiary)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 13)
                .frame(height: 46)
                .background(SumiTheme.subtle, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .strokeBorder(fieldFocused ? SumiTheme.accent : SumiTheme.lineStrong, lineWidth: fieldFocused ? 1.5 : 1)
                )

                if let errorMessage {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.circle.fill")
                            .font(.system(size: 14))
                            .padding(.top, 1)
                        Text(errorMessage)
                            .font(SumiFont.ui(13.5))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .foregroundStyle(SumiTheme.danger)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(SumiTheme.dangerSoft, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                }

                Button {
                    connect(to: inputURL, targetKey: "custom")
                } label: {
                    HStack(spacing: 8) {
                        if connectingTarget == "custom" {
                            ProgressView()
                                .tint(.white)
                        }
                        Text(connectingTarget == "custom" ? "Connecting…" : "Connect")
                            .font(SumiFont.ui(16, weight: .semibold))
                    }
                    .frame(maxWidth: .infinity)
                    .frame(height: 48)
                    .background(
                        inputURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy
                            ? SumiTheme.accent.opacity(0.45)
                            : SumiTheme.accent,
                        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                    )
                    .foregroundStyle(.white)
                }
                .disabled(inputURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy)
            }
            .padding(16)
            .background(SumiTheme.panel, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(SumiTheme.line, lineWidth: 1)
            )
        }
    }

    private func connect(to candidate: String, targetKey: String) {
        let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !busy else { return }
        connectingTarget = targetKey
        pendingTarget = nil
        errorMessage = nil
        fieldFocused = false
        Task {
            do {
                _ = try await store.verifyAndConnect(trimmed)
                connectingTarget = nil
                onDismiss?()
            } catch {
                if tailnet.enabled && !tailnet.status.isRunning {
                    pendingTarget = (trimmed, targetKey)
                }
                errorMessage = error.localizedDescription
                connectingTarget = nil
            }
        }
    }
}

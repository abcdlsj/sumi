import SwiftUI

struct ConnectView: View {
    @ObservedObject var store: ServerStore
    var isModal: Bool = false
    var onDismiss: (() -> Void)?

    @State private var inputURL: String = ""
    @State private var busy = false
    @State private var errorMessage: String?
    @FocusState private var fieldFocused: Bool

    private let accent = Color(red: 0.96, green: 0.44, blue: 0.22)

    var body: some View {
        NavigationStack {
            ZStack {
                Color(uiColor: .systemBackground)
                    .ignoresSafeArea()

                ScrollView {
                    VStack(alignment: .leading, spacing: 24) {
                        header
                        connectCard
                        if !store.recentServers.isEmpty {
                            recentSection
                        }
                    }
                    .padding(.horizontal, 22)
                    .padding(.top, isModal ? 12 : 44)
                    .padding(.bottom, 32)
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if isModal {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { onDismiss?() }
                    }
                }
            }
            .onAppear {
                if inputURL.isEmpty {
                    inputURL = store.activeURL?.absoluteString ?? store.recentServers.first ?? ""
                }
            }
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(accent)
                    .frame(width: 34, height: 34)
                    .overlay(
                        Image(systemName: "bubble.left.and.bubble.right.fill")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(.white)
                    )
                Text("Sumi")
                    .font(.system(size: 22, weight: .semibold, design: .rounded))
            }

            Text(isModal ? "Switch Sumi server" : "Connect to your Sumi server")
                .font(.system(size: 26, weight: .bold))
                .tracking(-0.4)
                .padding(.top, 4)

            Text("Enter the address of your remote Sumi server (HTTPS, Tailscale, or LAN) to open your spaces and agents.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var connectCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("SERVER URL")
                .font(.caption.monospaced())
                .foregroundStyle(.secondary)

            HStack(spacing: 10) {
                Image(systemName: "globe")
                    .foregroundStyle(.secondary)
                TextField(text: $inputURL, prompt: Text(verbatim: "https://sumi.example.com")) {
                    Text("Server URL")
                }
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.go)
                    .font(.system(.subheadline, design: .monospaced))
                    .focused($fieldFocused)
                    .onSubmit { connect() }

                if !inputURL.isEmpty {
                    Button {
                        inputURL = ""
                        errorMessage = nil
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.tertiary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 12)
            .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(fieldFocused ? accent : Color(uiColor: .separator).opacity(0.6), lineWidth: fieldFocused ? 1.5 : 1)
            )

            if let errorMessage {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.footnote)
                    Text(errorMessage)
                        .font(.footnote)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .foregroundStyle(.red)
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.red.opacity(0.1), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            Button(action: connect) {
                HStack(spacing: 8) {
                    if busy {
                        ProgressView()
                            .tint(.white)
                    }
                    Text(busy ? "Connecting…" : "Connect")
                        .font(.headline)
                }
                .frame(maxWidth: .infinity)
                .frame(height: 46)
                .background(inputURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy ? accent.opacity(0.45) : accent)
                .foregroundStyle(.white)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            .disabled(inputURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy)
        }
        .padding(18)
        .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Color(uiColor: .separator).opacity(0.45), lineWidth: 1)
        )
    }

    private var recentSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("RECENT SERVERS")
                .font(.caption.monospaced())
                .foregroundStyle(.secondary)

            VStack(spacing: 0) {
                ForEach(Array(store.recentServers.enumerated()), id: \.element) { idx, raw in
                    HStack(spacing: 10) {
                        Button {
                            inputURL = raw
                            connect()
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: store.activeURL?.absoluteString == raw ? "checkmark.circle.fill" : "clock")
                                    .foregroundStyle(store.activeURL?.absoluteString == raw ? accent : .secondary)
                                Text(raw)
                                    .font(.system(.subheadline, design: .monospaced))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                Spacer()
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        Button {
                            store.removeRecent(raw)
                        } label: {
                            Image(systemName: "trash")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .padding(6)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 11)

                    if idx < store.recentServers.count - 1 {
                        Divider().padding(.leading, 40)
                    }
                }
            }
            .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(Color(uiColor: .separator).opacity(0.45), lineWidth: 1)
            )
        }
    }

    private func connect() {
        let candidate = inputURL
        busy = true
        errorMessage = nil
        fieldFocused = false
        Task {
            do {
                _ = try await store.verifyAndConnect(candidate)
                busy = false
                onDismiss?()
            } catch {
                errorMessage = error.localizedDescription
                busy = false
            }
        }
    }
}

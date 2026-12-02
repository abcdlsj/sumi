import SwiftUI
import WebKit

struct WebViewScreen: View {
    let serverURL: URL
    let onSwitchServer: () -> Void

    @State private var isLoading = true
    @State private var loadError: String?
    @State private var reloadToken = UUID()

    var body: some View {
        ZStack {
            Color(uiColor: .systemBackground)
                .ignoresSafeArea()

            SumiWebView(
                url: serverURL,
                reloadToken: reloadToken,
                isLoading: $isLoading,
                loadError: $loadError
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if isLoading && loadError == nil {
                ProgressView()
                    .tint(Color(red: 0.96, green: 0.44, blue: 0.22))
            }

            if let loadError {
                offlineOverlay(message: loadError)
            }
        }
        .overlay(alignment: .topTrailing) {
            Menu {
                Section(ServerStore.displayLabel(for: serverURL)) {
                    Button {
                        loadError = nil
                        reloadToken = UUID()
                    } label: {
                        Label("Reload", systemImage: "arrow.clockwise")
                    }
                    Button(action: onSwitchServer) {
                        Label("Switch Server", systemImage: "globe")
                    }
                }
            } label: {
                Image(systemName: "globe")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 30, height: 30)
                    .background(.ultraThinMaterial, in: Circle())
                    .overlay(Circle().strokeBorder(Color(uiColor: .separator).opacity(0.45), lineWidth: 0.5))
            }
            .accessibilityLabel("Server options")
            .padding(.top, 10)
            .padding(.trailing, 12)
        }
    }

    private func offlineOverlay(message: String) -> some View {
        VStack(spacing: 14) {
            Image(systemName: "wifi.exclamationmark")
                .font(.system(size: 30))
                .foregroundStyle(.secondary)
            Text("Couldn't reach Sumi server")
                .font(.headline)
            Text(message)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 28)
            HStack(spacing: 12) {
                Button("Retry") {
                    loadError = nil
                    reloadToken = UUID()
                }
                .buttonStyle(.borderedProminent)
                .tint(Color(red: 0.96, green: 0.44, blue: 0.22))

                Button("Switch Server", action: onSwitchServer)
                    .buttonStyle(.bordered)
            }
            .padding(.top, 4)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(uiColor: .systemBackground))
    }
}

private struct SumiWebView: UIViewRepresentable {
    let url: URL
    let reloadToken: UUID
    @Binding var isLoading: Bool
    @Binding var loadError: String?

    func makeCoordinator() -> Coordinator {
        Coordinator(serverOrigin: originString(url), isLoading: $isLoading, loadError: $loadError)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = true
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.contentInsetAdjustmentBehavior = .automatic

        context.coordinator.loadedURL = url
        context.coordinator.lastReloadToken = reloadToken
        webView.load(URLRequest(url: url))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.serverOrigin = originString(url)
        if context.coordinator.loadedURL != url || context.coordinator.lastReloadToken != reloadToken {
            context.coordinator.loadedURL = url
            context.coordinator.lastReloadToken = reloadToken
            webView.load(URLRequest(url: url))
        }
    }

    private func originString(_ url: URL) -> String {
        var comps = URLComponents()
        comps.scheme = url.scheme?.lowercased()
        comps.host = url.host?.lowercased()
        comps.port = url.port
        return comps.string ?? url.absoluteString
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var serverOrigin: String
        var loadedURL: URL?
        var lastReloadToken: UUID?
        @Binding var isLoading: Bool
        @Binding var loadError: String?

        init(serverOrigin: String, isLoading: Binding<Bool>, loadError: Binding<String?>) {
            self.serverOrigin = serverOrigin
            self._isLoading = isLoading
            self._loadError = loadError
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            isLoading = true
            loadError = nil
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            isLoading = false
            loadError = nil
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            let nsErr = error as NSError
            if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
                return
            }
            isLoading = false
            loadError = error.localizedDescription
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            let nsErr = error as NSError
            if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
                return
            }
            isLoading = false
            loadError = error.localizedDescription
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let target = navigationAction.request.url else {
                decisionHandler(.allow)
                return
            }
            if navigationAction.navigationType == .linkActivated,
               let scheme = target.scheme?.lowercased(),
               scheme == "http" || scheme == "https" {
                var comps = URLComponents()
                comps.scheme = scheme
                comps.host = target.host?.lowercased()
                comps.port = target.port
                let targetOrigin = comps.string ?? ""
                if targetOrigin != serverOrigin {
                    UIApplication.shared.open(target)
                    decisionHandler(.cancel)
                    return
                }
            }
            decisionHandler(.allow)
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if let url = navigationAction.request.url {
                UIApplication.shared.open(url)
            }
            return nil
        }
    }
}

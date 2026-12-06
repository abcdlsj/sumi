import ObjectiveC.runtime
import SwiftUI
import WebKit

struct WebViewScreen: View {
    let loadURL: URL
    let displayURL: URL
    let onSwitchServer: () -> Void

    @State private var isLoading = true
    @State private var loadError: String?
    @State private var reloadToken = UUID()

    var body: some View {
        ZStack {
            SumiTheme.bg
                .ignoresSafeArea()

            SumiWebView(
                url: loadURL,
                displayURL: displayURL,
                reloadToken: reloadToken,
                isLoading: $isLoading,
                loadError: $loadError,
                onSwitchServer: onSwitchServer,
                onReload: {
                    loadError = nil
                    reloadToken = UUID()
                }
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .ignoresSafeArea(edges: .bottom)

            if isLoading && loadError == nil {
                ProgressView()
                    .tint(SumiTheme.accent)
            }

            if let loadError {
                offlineOverlay(message: loadError)
            }
        }
    }

    private func offlineOverlay(message: String) -> some View {
        VStack(spacing: 16) {
            SumiBrandMark(size: 46)
                .opacity(0.9)

            VStack(spacing: 6) {
                Text("Couldn't reach server")
                    .font(.system(size: 20, weight: .semibold))
                    .foregroundStyle(SumiTheme.fg)

                Text(ServerStore.displayLabel(for: displayURL))
                    .font(.system(size: 13, design: .monospaced))
                    .foregroundStyle(SumiTheme.fgSecondary)

                Text(message)
                    .font(.system(size: 14.5))
                    .foregroundStyle(SumiTheme.fgSecondary)
                    .multilineTextAlignment(.center)
                    .padding(.top, 4)
                    .padding(.horizontal, 28)
            }

            HStack(spacing: 10) {
                Button {
                    loadError = nil
                    reloadToken = UUID()
                } label: {
                    Text("Retry")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 20)
                        .frame(height: 44)
                        .background(SumiTheme.accent, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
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
            .padding(.top, 6)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(SumiTheme.bg.ignoresSafeArea())
    }
}

private struct SumiWebView: UIViewRepresentable {
    let url: URL
    let displayURL: URL
    let reloadToken: UUID
    @Binding var isLoading: Bool
    @Binding var loadError: String?
    let onSwitchServer: () -> Void
    let onReload: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(
            serverOrigin: originString(url),
            isLoading: $isLoading,
            loadError: $loadError,
            onSwitchServer: onSwitchServer,
            onReload: onReload
        )
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true

        let controller = WKUserContentController()
        controller.add(context.coordinator, name: "sumiIOS")
        controller.addUserScript(Self.bridgeUserScript(for: displayURL))
        config.userContentController = controller

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        // Let Sumi's in-app touch gestures handle edge-swipe navigation instead of WKWebView browser history.
        webView.allowsBackForwardNavigationGestures = false
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.keyboardDismissMode = .interactive
        webView.hideInputAccessoryView()

        context.coordinator.loadedURL = url
        context.coordinator.loadedDisplayURL = displayURL
        context.coordinator.lastReloadToken = reloadToken
        webView.load(URLRequest(url: url))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.serverOrigin = originString(url)
        context.coordinator.onSwitchServer = onSwitchServer
        context.coordinator.onReload = onReload
        if context.coordinator.loadedURL != url
            || context.coordinator.loadedDisplayURL != displayURL
            || context.coordinator.lastReloadToken != reloadToken {
            webView.configuration.userContentController.removeAllUserScripts()
            webView.configuration.userContentController.addUserScript(Self.bridgeUserScript(for: displayURL))
            context.coordinator.loadedURL = url
            context.coordinator.loadedDisplayURL = displayURL
            context.coordinator.lastReloadToken = reloadToken
            webView.load(URLRequest(url: url))
        }
    }

    private static func bridgeUserScript(for url: URL) -> WKUserScript {
        let label = ServerStore.displayLabel(for: url)
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
        let raw = url.absoluteString
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
        let js = """
        window.__SUMI_IOS__ = {
          serverLabel: "\(label)",
          serverUrl: "\(raw)",
          openServerPicker: function() {
            window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.sumiIOS && window.webkit.messageHandlers.sumiIOS.postMessage({ action: "switchServer" });
          },
          reload: function() {
            window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.sumiIOS && window.webkit.messageHandlers.sumiIOS.postMessage({ action: "reload" });
          }
        };
        """
        return WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true)
    }

    private func originString(_ url: URL) -> String {
        var comps = URLComponents()
        comps.scheme = url.scheme?.lowercased()
        comps.host = url.host?.lowercased()
        comps.port = url.port
        return comps.string ?? url.absoluteString
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        var serverOrigin: String
        var loadedURL: URL?
        var loadedDisplayURL: URL?
        var lastReloadToken: UUID?
        @Binding var isLoading: Bool
        @Binding var loadError: String?
        var onSwitchServer: () -> Void
        var onReload: () -> Void

        init(
            serverOrigin: String,
            isLoading: Binding<Bool>,
            loadError: Binding<String?>,
            onSwitchServer: @escaping () -> Void,
            onReload: @escaping () -> Void
        ) {
            self.serverOrigin = serverOrigin
            self._isLoading = isLoading
            self._loadError = loadError
            self.onSwitchServer = onSwitchServer
            self.onReload = onReload
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "sumiIOS",
                  let body = message.body as? [String: Any],
                  let action = body["action"] as? String else { return }
            DispatchQueue.main.async {
                if action == "switchServer" {
                    self.onSwitchServer()
                } else if action == "reload" {
                    self.onReload()
                }
            }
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

private final class NoInputAccessoryTarget: NSObject {
    @objc var inputAccessoryView: AnyObject? { nil }
}

private extension WKWebView {
    /// Suppress WKContentView's default form accessory bar (`^ v ✓`) so the chat composer sits flush above the keyboard.
    func hideInputAccessoryView() {
        guard let target = scrollView.subviews.first(where: {
            String(describing: type(of: $0)).hasPrefix("WKContent")
        }) else {
            return
        }

        let currentClass: AnyClass = type(of: target)
        let currentName = String(cString: class_getName(currentClass))
        let subclassName = "\(currentName)_SumiNoInputAccessory"
        guard !currentName.hasSuffix("_SumiNoInputAccessory") else { return }

        let subclass: AnyClass
        if let existing = objc_lookUpClass(subclassName) {
            subclass = existing
        } else {
            guard let created = objc_allocateClassPair(currentClass, subclassName, 0),
                  let method = class_getInstanceMethod(
                    NoInputAccessoryTarget.self,
                    #selector(getter: NoInputAccessoryTarget.inputAccessoryView)
                  ) else {
                return
            }
            let imp = method_getImplementation(method)
            let types = method_getTypeEncoding(method)
            class_addMethod(created, #selector(getter: UIResponder.inputAccessoryView), imp, types)
            objc_registerClassPair(created)
            subclass = created
        }

        object_setClass(target, subclass)
    }
}

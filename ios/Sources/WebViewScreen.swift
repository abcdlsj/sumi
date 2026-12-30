import AVFoundation
import ObjectiveC.runtime
import Speech
import SwiftUI
import UserNotifications
import WebKit

struct WebLoadError: Equatable {
    let message: String
    let autoRetryable: Bool
}

struct WebViewScreen: View {
    let loadURL: URL?
    let displayURL: URL
    let reloadToken: UUID
    let resumeToken: UUID
    @Binding var isReady: Bool
    @Binding var loadError: WebLoadError?
    let onSwitchServer: () -> Void
    let onReload: () -> Void

    var body: some View {
        SumiWebView(
            url: loadURL,
            displayURL: displayURL,
            reloadToken: reloadToken,
            resumeToken: resumeToken,
            isReady: $isReady,
            loadError: $loadError,
            onSwitchServer: onSwitchServer,
            onReload: onReload
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(SumiTheme.bg)
        .ignoresSafeArea(.container, edges: .bottom)
    }
}

private struct SumiWebView: UIViewRepresentable {
    let url: URL?
    let displayURL: URL
    let reloadToken: UUID
    let resumeToken: UUID
    @Binding var isReady: Bool
    @Binding var loadError: WebLoadError?
    let onSwitchServer: () -> Void
    let onReload: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(
            serverOrigin: url.map(originString) ?? "",
            isReady: $isReady,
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
        webView.allowsLinkPreview = false
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.keyboardDismissMode = .interactive
        webView.scrollView.bounces = false
        webView.scrollView.alwaysBounceVertical = false
        webView.scrollView.alwaysBounceHorizontal = false
        webView.scrollView.showsVerticalScrollIndicator = false
        webView.scrollView.showsHorizontalScrollIndicator = false
        webView.scrollView.delegate = context.coordinator
        // Deliver touches immediately to web content so edge-swipe back and taps don't lag behind scrollView delay.
        webView.scrollView.delaysContentTouches = false
        webView.scrollView.canCancelContentTouches = true
        webView.hideInputAccessoryView()

        context.coordinator.webView = webView
        context.coordinator.loadedDisplayURL = displayURL
        context.coordinator.lastReloadToken = reloadToken
        context.coordinator.lastResumeToken = resumeToken
        if let url {
            context.coordinator.loadedURL = url
            webView.load(URLRequest(url: url))
        }
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.serverOrigin = url.map(originString) ?? ""
        context.coordinator.onSwitchServer = onSwitchServer
        context.coordinator.onReload = onReload

        guard let url else { return }

        if context.coordinator.loadedURL != url
            || context.coordinator.loadedDisplayURL != displayURL
            || context.coordinator.lastReloadToken != reloadToken {
            webView.configuration.userContentController.removeAllUserScripts()
            webView.configuration.userContentController.addUserScript(Self.bridgeUserScript(for: displayURL))
            context.coordinator.loadedURL = url
            context.coordinator.webView = webView
        context.coordinator.loadedDisplayURL = displayURL
            context.coordinator.lastReloadToken = reloadToken
            context.coordinator.lastResumeToken = resumeToken
            webView.load(URLRequest(url: url))
            return
        }

        if context.coordinator.lastResumeToken != resumeToken {
            context.coordinator.lastResumeToken = resumeToken
            if context.coordinator.needsReloadOnResume || webView.url == nil {
                context.coordinator.needsReloadOnResume = false
                webView.load(URLRequest(url: url))
            } else if isReady {
                webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('sumi:resume'));")
            }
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
        document.documentElement.classList.add("ios");
        (function() {
          function lockViewport() {
            var meta = document.querySelector('meta[name="viewport"]');
            if (!meta) return;
            var content = meta.getAttribute("content") || "";
            if (content.indexOf("user-scalable=no") === -1) {
              meta.setAttribute("content", content + ", maximum-scale=1.0, user-scalable=no");
            }
          }
          if (document.readyState === "loading") {
            document.addEventListener("DOMContentLoaded", lockViewport, { once: true });
          } else {
            lockViewport();
          }
          document.addEventListener("gesturestart", function(e) { e.preventDefault(); }, { passive: false });
        })();
        window.__SUMI_IOS__ = {
          serverLabel: "\(label)",
          serverUrl: "\(raw)",
          speechSupported: true,
          openServerPicker: function() {
            window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.sumiIOS && window.webkit.messageHandlers.sumiIOS.postMessage({ action: "switchServer" });
          },
          reload: function() {
            window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.sumiIOS && window.webkit.messageHandlers.sumiIOS.postMessage({ action: "reload" });
          },
          startSpeech: function() {
            window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.sumiIOS && window.webkit.messageHandlers.sumiIOS.postMessage({ action: "startSpeech" });
          },
          stopSpeech: function() {
            window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.sumiIOS && window.webkit.messageHandlers.sumiIOS.postMessage({ action: "stopSpeech" });
          },
          notify: function(opts) {
            window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.sumiIOS && window.webkit.messageHandlers.sumiIOS.postMessage({ action: "notify", title: (opts && opts.title) || "Sumi", body: (opts && opts.body) || "" });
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

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, UIScrollViewDelegate {
        weak var webView: WKWebView?
        private lazy var speech = SpeechDictationController { [weak self] payload in
            self?.emitSpeechEvent(payload)
        }
        var serverOrigin: String
        var loadedURL: URL?
        var loadedDisplayURL: URL?
        var lastReloadToken: UUID?
        var lastResumeToken: UUID?
        var needsReloadOnResume = false
        @Binding var isReady: Bool
        @Binding var loadError: WebLoadError?
        var onSwitchServer: () -> Void
        var onReload: () -> Void

        init(
            serverOrigin: String,
            isReady: Binding<Bool>,
            loadError: Binding<WebLoadError?>,
            onSwitchServer: @escaping () -> Void,
            onReload: @escaping () -> Void
        ) {
            self.serverOrigin = serverOrigin
            self._isReady = isReady
            self._loadError = loadError
            self.onSwitchServer = onSwitchServer
            self.onReload = onReload
        }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? {
            // Disable browser-level pinch zoom; in-app ImageLightbox handles image zoom directly.
            nil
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
                } else if action == "startSpeech" {
                    self.speech.start()
                } else if action == "stopSpeech" {
                    self.speech.stop()
                } else if action == "notify" {
                    let title = (body["title"] as? String) ?? "Sumi"
                    let text = (body["body"] as? String) ?? ""
                    Self.postLocalNotification(title: title, body: text)
                }
            }
        }

        private func emitSpeechEvent(_ payload: [String: Any]) {
            guard let data = try? JSONSerialization.data(withJSONObject: payload),
                  let json = String(data: data, encoding: .utf8) else { return }
            DispatchQueue.main.async {
                self.webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('sumi:speech', { detail: \(json) }));")
            }
        }

        private static func postLocalNotification(title: String, body: String) {
            let center = UNUserNotificationCenter.current()
            center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
                guard granted else { return }
                let content = UNMutableNotificationContent()
                content.title = title
                content.body = body
                content.sound = .default
                let req = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
                center.add(req, withCompletionHandler: nil)
            }
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            loadError = nil
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            isReady = true
            loadError = nil
        }

        /// WebKit builds navigation errors in its network process, which localizes them to the
        /// device language (e.g. Chinese) even though the app UI is English. Map the common
        /// cases to fixed English text instead of using `localizedDescription`.
        static func loadError(for error: Error) -> WebLoadError {
            let nsErr = error as NSError
            switch nsErr.domain {
            case NSURLErrorDomain:
                switch nsErr.code {
                case NSURLErrorTimedOut:
                    return WebLoadError(message: "The request timed out.", autoRetryable: false)
                case NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed:
                    return WebLoadError(message: "Server not found.", autoRetryable: false)
                case NSURLErrorCannotConnectToHost:
                    return WebLoadError(message: "Could not connect to the server.", autoRetryable: true)
                case NSURLErrorNetworkConnectionLost:
                    return WebLoadError(message: "The network connection was lost.", autoRetryable: true)
                case NSURLErrorNotConnectedToInternet:
                    return WebLoadError(message: "No internet connection.", autoRetryable: false)
                case NSURLErrorSecureConnectionFailed, NSURLErrorServerCertificateUntrusted,
                     NSURLErrorServerCertificateHasBadDate, NSURLErrorServerCertificateNotYetValid,
                     NSURLErrorServerCertificateHasUnknownRoot:
                    return WebLoadError(message: "A secure connection to the server could not be made.", autoRetryable: false)
                case NSURLErrorBadServerResponse, NSURLErrorCannotParseResponse, NSURLErrorZeroByteResource:
                    return WebLoadError(message: "The server sent an invalid response.", autoRetryable: true)
                default:
                    return WebLoadError(message: "Network error (\(nsErr.code)).", autoRetryable: true)
                }
            case "WebKitErrorDomain":
                return WebLoadError(message: "The page could not be loaded (WebKit \(nsErr.code)).", autoRetryable: true)
            case NSPOSIXErrorDomain:
                return WebLoadError(message: "Network error (POSIX \(nsErr.code)).", autoRetryable: true)
            default:
                return WebLoadError(message: "Connection failed (\(nsErr.domain) \(nsErr.code)).", autoRetryable: true)
            }
        }

        static func proxyError(_ code: String, statusCode: Int) -> WebLoadError {
            switch code {
            case "peer_offline":
                return WebLoadError(message: "Server appears offline or asleep on your Tailnet.", autoRetryable: false)
            case "dial_timeout":
                return WebLoadError(message: "Timed out reaching the server over Tailnet.", autoRetryable: false)
            case "connection_refused":
                return WebLoadError(message: "Host is reachable, but Sumi server is not running.", autoRetryable: false)
            default:
                return WebLoadError(message: "Server returned HTTP \(statusCode)", autoRetryable: true)
            }
        }

        private static func shouldIgnoreNavigationError(_ error: Error) -> Bool {
            let nsErr = error as NSError
            if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
                return true
            }
            // WebKitErrorFrameLoadInterruptedByPolicyChange (102) is fired right after
            // decidePolicyFor calls decisionHandler(.cancel) (e.g. HTTP 5xx handling or opening
            // an external link in Safari). Ignore it so it never overwrites the real error or
            // surfaces a misleading "Frame load interrupted" screen.
            if nsErr.domain == "WebKitErrorDomain" && nsErr.code == 102 {
                return true
            }
            return false
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            if Self.shouldIgnoreNavigationError(error) {
                return
            }
            loadError = Self.loadError(for: error)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            if Self.shouldIgnoreNavigationError(error) {
                return
            }
            loadError = Self.loadError(for: error)
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationResponse: WKNavigationResponse,
            decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
        ) {
            if navigationResponse.isForMainFrame,
               let http = navigationResponse.response as? HTTPURLResponse,
               http.statusCode >= 500 {
                self.isReady = false
                if let code = http.value(forHTTPHeaderField: "X-Sumi-Proxy-Error"), !code.isEmpty {
                    self.loadError = Self.proxyError(code, statusCode: http.statusCode)
                } else {
                    self.loadError = WebLoadError(message: "Server returned HTTP \(http.statusCode)", autoRetryable: true)
                }
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            // iOS jetsams backgrounded WKWebView content processes under memory pressure;
            // if the app is still backgrounded, defer the reload until foreground resume finishes
            // so we don't fire a doomed request against suspended sockets.
            DispatchQueue.main.async {
                self.isReady = false
                self.loadError = nil
                if UIApplication.shared.applicationState == .active {
                    self.needsReloadOnResume = false
                    self.onReload()
                } else {
                    self.needsReloadOnResume = true
                }
            }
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

private final class SpeechDictationController {
    private let emit: ([String: Any]) -> Void
    private let audioEngine = AVAudioEngine()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var recognizer: SFSpeechRecognizer?
    private var isRecording = false

    init(emit: @escaping ([String: Any]) -> Void) {
        self.emit = emit
    }

    func start() {
        if isRecording {
            stop()
            return
        }
        SFSpeechRecognizer.requestAuthorization { [weak self] authStatus in
            DispatchQueue.main.async {
                guard let self else { return }
                guard authStatus == .authorized else {
                    self.emit(["recording": false, "error": "Speech recognition permission denied."])
                    return
                }
                AVAudioSession.sharedInstance().requestRecordPermission { granted in
                    DispatchQueue.main.async {
                        guard granted else {
                            self.emit(["recording": false, "error": "Microphone permission denied."])
                            return
                        }
                        self.beginRecording()
                    }
                }
            }
        }
    }

    private func beginRecording() {
        stopInternal(notifyStop: false)

        let preferredLocale = Locale.preferredLanguages.first.map(Locale.init(identifier:)) ?? Locale.current
        let rec = SFSpeechRecognizer(locale: preferredLocale) ?? SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")) ?? SFSpeechRecognizer()
        guard let rec, rec.isAvailable else {
            emit(["recording": false, "error": "Speech recognition is unavailable right now."])
            return
        }
        recognizer = rec

        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .measurement, options: .duckOthers)
            try session.setActive(true, options: .notifyOthersOnDeactivation)

            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            recognitionRequest = request

            let inputNode = audioEngine.inputNode
            let format = inputNode.outputFormat(forBus: 0)
            inputNode.removeTap(onBus: 0)
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak request] buffer, _ in
                request?.append(buffer)
            }

            audioEngine.prepare()
            try audioEngine.start()
            isRecording = true
            emit(["recording": true, "text": "", "isFinal": false])

            recognitionTask = rec.recognitionTask(with: request) { [weak self] result, error in
                DispatchQueue.main.async {
                    guard let self else { return }
                    if let result {
                        let text = result.bestTranscription.formattedString
                        self.emit(["recording": !result.isFinal, "text": text, "isFinal": result.isFinal])
                        if result.isFinal {
                            self.stopInternal(notifyStop: false)
                        }
                    } else if let error {
                        let wasRecording = self.isRecording
                        self.stopInternal(notifyStop: false)
                        if wasRecording {
                            self.emit(["recording": false, "error": error.localizedDescription])
                        }
                    }
                }
            }
        } catch {
            stopInternal(notifyStop: false)
            emit(["recording": false, "error": error.localizedDescription])
        }
    }

    func stop() {
        stopInternal(notifyStop: true)
    }

    private func stopInternal(notifyStop: Bool) {
        let wasRecording = isRecording
        isRecording = false
        if audioEngine.isRunning {
            audioEngine.stop()
            audioEngine.inputNode.removeTap(onBus: 0)
        }
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        if notifyStop && wasRecording {
            emit(["recording": false, "isFinal": true])
        }
    }
}

import SwiftUI

@main
struct SumiApp: App {
    @StateObject private var tailnet: TailnetManager
    @StateObject private var store: ServerStore
    @Environment(\.scenePhase) private var scenePhase
    @State private var backgroundedAt: Date?
    @State private var inactiveAt: Date?
    @State private var foregroundResumeToken = UUID()

    init() {
        let tm = TailnetManager()
        _tailnet = StateObject(wrappedValue: tm)
        _store = StateObject(wrappedValue: ServerStore(tailnet: tm))
    }

    var body: some Scene {
        WindowGroup {
            ContentView(store: store, tailnet: tailnet, foregroundResumeToken: foregroundResumeToken)
                .onChange(of: scenePhase) { phase in
                    switch phase {
                    case .background:
                        backgroundedAt = Date()
                        inactiveAt = nil
                    case .inactive:
                        if inactiveAt == nil {
                            inactiveAt = Date()
                        }
                    case .active:
                        let awayLongEnough = inactiveAt.map { Date().timeIntervalSince($0) >= 5 } ?? false
                        if backgroundedAt != nil || awayLongEnough {
                            backgroundedAt = nil
                            inactiveAt = nil
                            foregroundResumeToken = UUID()
                        } else {
                            inactiveAt = nil
                            tailnet.refreshNow()
                        }
                    @unknown default:
                        break
                    }
                }
        }
    }
}

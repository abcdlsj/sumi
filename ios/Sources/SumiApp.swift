import SwiftUI

@main
struct SumiApp: App {
    @StateObject private var tailnet: TailnetManager
    @StateObject private var store: ServerStore
    @Environment(\.scenePhase) private var scenePhase
    @State private var backgroundedAt: Date?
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
                    case .active:
                        if backgroundedAt != nil {
                            backgroundedAt = nil
                            foregroundResumeToken = UUID()
                        } else {
                            tailnet.refreshNow()
                        }
                    default:
                        break
                    }
                }
        }
    }
}

import SwiftUI

@main
struct SumiApp: App {
    @StateObject private var tailnet: TailnetManager
    @StateObject private var store: ServerStore
    @Environment(\.scenePhase) private var scenePhase

    init() {
        let tm = TailnetManager()
        _tailnet = StateObject(wrappedValue: tm)
        _store = StateObject(wrappedValue: ServerStore(tailnet: tm))
    }

    var body: some Scene {
        WindowGroup {
            ContentView(store: store, tailnet: tailnet)
                .onChange(of: scenePhase) { phase in
                    if phase == .active {
                        tailnet.refreshNow()
                    }
                }
        }
    }
}

import SwiftUI

@main
struct SumiApp: App {
    @StateObject private var store = ServerStore()

    var body: some Scene {
        WindowGroup {
            ContentView(store: store)
        }
    }
}

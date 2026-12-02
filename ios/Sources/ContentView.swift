import SwiftUI

struct ContentView: View {
    @ObservedObject var store: ServerStore
    @State private var showSwitcher = false

    var body: some View {
        Group {
            if let url = store.activeURL {
                WebViewScreen(serverURL: url) {
                    showSwitcher = true
                }
            } else {
                ConnectView(store: store)
            }
        }
        .sheet(isPresented: $showSwitcher) {
            ConnectView(store: store, isModal: true) {
                showSwitcher = false
            }
        }
    }
}

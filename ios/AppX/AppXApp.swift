import SwiftUI

@main
struct AppXApp: App {
    var body: some Scene {
        WindowGroup {
            WebAppView()
                .background(Color(uiColor: WebAppView.pageBackground).ignoresSafeArea())
        }
    }
}

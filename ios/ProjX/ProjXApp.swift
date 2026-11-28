import SwiftUI

@main
struct ProjXApp: App {
    var body: some Scene {
        WindowGroup {
            WebAppView()
                .background(Color(uiColor: WebAppView.pageBackground).ignoresSafeArea())
        }
    }
}

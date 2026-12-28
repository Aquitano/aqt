import NotchCore
import SwiftUI

/// Branches on argv before AppKit loads, so the same binary serves as a hook client without starting the UI.
@main
enum NotchMain {
    static func main() {
        switch CommandLine.arguments.dropFirst().first {
        case "--agent-hook": HookClient.dispatch(Array(CommandLine.arguments.dropFirst()))
        default: NotchApp.main()
        }
    }
}

struct NotchApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        SwiftUI.Settings {
            SettingsView(settings: appDelegate.env.settings)
                .injectNotchEnvironment(appDelegate.env)
        }
    }
}

import AppKit
import NotchCore

/// macOS has no public API to set Low Power Mode, so this runs a user-installed shortcut; a signed copy ships in
/// the bundle. The state comes back through `NSProcessInfoPowerStateDidChange`.
@MainActor
@Observable
final class PowerModeController {
    nonisolated static let shortcutName = "Toggle Low Power Mode"

    /// nil until the first `shortcuts list` check completes.
    private(set) var shortcutInstalled: Bool?
    private(set) var isToggling = false

    private unowned let activities: ActivityManager
    private var refreshTask: Task<Void, Never>?

    init(activities: ActivityManager) {
        self.activities = activities
    }

    func refreshAvailability() {
        guard refreshTask == nil else { return }
        refreshTask = Task.detached(priority: .utility) { [weak self] in
            let installed = ShortcutsManager.installed().contains(Self.shortcutName)
            guard let self else { return }
            await MainActor.run {
                self.shortcutInstalled = installed
                self.refreshTask = nil
            }
        }
    }

    func installShortcut() {
        guard let url = Bundle.main.url(forResource: Self.shortcutName, withExtension: "shortcut") else {
            Log.app.error("Bundled Low Power Mode shortcut missing from Resources")
            return
        }
        NSWorkspace.shared.open(url)
    }

    func toggle() {
        guard !isToggling else { return }
        guard shortcutInstalled == true else {
            refreshAvailability()
            activities.peek(
                title: "Shortcut needed",
                message: "Install the Low Power Mode shortcut in Settings",
                symbol: "leaf.fill", tint: .warning, ttl: 5
            )
            return
        }
        isToggling = true
        Task.detached(priority: .userInitiated) { [weak self] in
            let result = try? Subprocess.run(ShortcutsManager.cli, ["run", Self.shortcutName])
            guard let self else { return }
            await MainActor.run {
                self.isToggling = false
                guard result?.status != 0 else { return }
                let detail = result?.errorText.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                self.activities.peek(
                    title: "Low Power Mode failed",
                    message: detail.isEmpty ? "The shortcut did not run" : detail,
                    symbol: "exclamationmark.triangle", tint: .warning, ttl: 5
                )
            }
        }
    }
}

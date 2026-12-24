import Foundation
import NotchCore

@MainActor
@Observable
final class ShortcutsManager {
    private(set) var available: [String] = []

    private let activities: ActivityManager

    init(activities: ActivityManager) {
        self.activities = activities
    }

    func refreshAvailable() {
        Task.detached(priority: .utility) { [weak self] in
            let names = Self.installed()
            guard let self else { return }
            await MainActor.run { self.available = names }
        }
    }

    func run(_ name: String) {
        Task.detached(priority: .userInitiated) { [weak self] in
            let result = try? Subprocess.run(Self.cli, ["run", name])
            guard let self, result?.status != 0 else { return }
            let detail = result?.errorText.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            await MainActor.run {
                self.activities.publish(Activity(
                    kind: .peek(
                        title: "Shortcut failed",
                        message: detail.isEmpty ? name : detail,
                        symbol: "exclamationmark.triangle",
                        tint: .warning
                    ),
                    priority: .urgent, createdAt: Date(), ttl: 4
                ))
            }
        }
    }

    nonisolated static let cli = "/usr/bin/shortcuts"

    nonisolated static func installed() -> [String] {
        (try? Subprocess.run(cli, ["list"]))?.outputText.split(separator: "\n").map(String.init) ?? []
    }
}

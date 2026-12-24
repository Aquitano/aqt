import Foundation
import NotchCore

/// A GUI app's PATH is too sparse for `which`, so this checks common binary locations and config directories.
struct CLIDetector {
    func isInstalled(_ kind: AgentKind) -> Bool {
        switch kind {
        case .claudeCode:
            exists(bin("claude") + [home(".local/share/claude"), home(".claude")])
        case .codex:
            exists(bin("codex") + [home(".codex"), "/Applications/Codex.app"])
        case .openCode:
            exists(bin("opencode") + [home(".config/opencode"), home(".opencode/bin/opencode")])
        case .ohMyPi:
            exists(bin("omp") + [home(".omp")])
        case .t3code:
            // Also runnable install-free via `npx t3`, so the Settings row never
            // gates on this — pairing succeeding is the real proof.
            exists(bin("t3") + [home(".t3"), "/Applications/T3 Code.app"])
        }
    }

    private func exists(_ paths: [String]) -> Bool {
        paths.contains { FileManager.default.fileExists(atPath: $0) }
    }

    private func bin(_ name: String) -> [String] {
        [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            home(".local/bin"),
            home(".bun/bin"),
            home("Library/pnpm"),
            home(".opencode/bin"),
        ]
        .map { "\($0)/\(name)" }
    }

    private func home(_ path: String) -> String {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(path).path
    }
}

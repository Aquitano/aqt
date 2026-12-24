import AppKit
import NotchCore

/// A session whose window died keeps running on an orphaned pty. Jumping to one has nowhere to land, and matching
/// by directory would pick an unrelated tab.
/// Shared by the scanner and the jumper so both agree on what is reachable.
enum TerminalAttachment {
    /// Multiplexer-hosted panes are attached whatever their ancestry: a detached
    /// server owns them, so a client can draw them again at any time. Everything
    /// else has to still reach a Dock-visible app.
    static func isAttached(pid: pid_t, herdrPane: String?, lookup: ProcessLookup) -> Bool {
        if herdrPane != nil {
            return true
        }
        if lookup.firstAncestor(of: pid, where: { isMultiplexerServer($0, lookup: lookup) }) != nil {
            return true
        }
        return guiAncestor(of: pid, lookup: lookup) != nil
    }

    /// The window hosting a terminal process. A stale herdr client has none: its chain ends at launchd.
    static func guiAncestor(of pid: pid_t, lookup: ProcessLookup) -> NSRunningApplication? {
        lookup.firstAncestor(of: pid) {
            let app = NSRunningApplication(processIdentifier: $0)
            return app?.bundleIdentifier != nil && app?.activationPolicy == .regular
        }.flatMap(NSRunningApplication.init(processIdentifier:))
    }

    private static let multiplexers: Set<String> = ["tmux", "herdr", "screen", "zellij"]

    private static func isMultiplexerServer(_ pid: pid_t, lookup: ProcessLookup) -> Bool {
        guard let path = lookup.path(of: pid) else { return false }
        return multiplexers.contains((path as NSString).lastPathComponent)
    }
}

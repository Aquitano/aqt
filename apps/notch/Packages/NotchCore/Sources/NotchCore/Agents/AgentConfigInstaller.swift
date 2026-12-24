import Foundation

/// Disabling removes only our own entries. Config is often a dotfiles symlink, so writes go through to the real
/// target and never replace the link.
package struct AgentConfigInstaller {
    package enum InstallerError: Error, LocalizedError, Equatable {
        /// Present but unreadable: overwriting would destroy the user's settings.
        case settingsUnreadable
        case unexpectedHooksShape
        /// Kept changing while we merged; a last-writer-wins replacement would drop the other edit.
        case concurrentModification
        /// No marker line, so the file is the user's own.
        case pluginNotOurs(path: String)

        package var errorDescription: String? {
            switch self {
            case .settingsUnreadable:
                return "The agent's settings file couldn't be parsed, so it was left untouched."
            case .unexpectedHooksShape:
                return "The agent's hooks configuration has an unexpected format, so it was left untouched."
            case .concurrentModification:
                return "The agent's settings changed while Notch was updating them. Nothing was overwritten; try again."
            case let .pluginNotOurs(path):
                let display = (path as NSString).abbreviatingWithTildeInPath
                return "\(display) already exists and wasn't written by Notch, so it was left untouched. Move it aside and try again."
            }
        }
    }

    private let home: URL
    /// Test seam used to simulate another process editing between read and write.
    private let beforeWrite: ((URL) -> Void)?
    private static let mutationLock = NSLock()

    package init(
        home: URL = FileManager.default.homeDirectoryForCurrentUser,
        beforeWrite: ((URL) -> Void)? = nil
    ) {
        self.home = home
        self.beforeWrite = beforeWrite
    }

    private var claudeSettingsURL: URL {
        home.appendingPathComponent(".claude/settings.json")
    }

    private var bridgeDir: URL {
        home.appendingPathComponent(".notch/bin", isDirectory: true)
    }

    private var bridgeURL: URL {
        bridgeDir.appendingPathComponent("notch-agent-hook")
    }

    private var appPathCacheURL: URL {
        bridgeDir.appendingPathComponent(".app-path")
    }

    private var statusLineURL: URL {
        bridgeDir.appendingPathComponent("notch-statusline")
    }

    private var statusLineOrigURL: URL {
        bridgeDir.appendingPathComponent(".statusline-orig.json")
    }

    /// A copy of the user's statusLine kept in settings.json, so uninstall restores it even after ~/.notch is
    /// deleted. NSNull means there was none.
    private static let statusLineBackupKey = "notchStatusLineBackup"

    private var codexHooksURL: URL {
        home.appendingPathComponent(".codex/hooks.json")
    }

    private var openCodePluginURL: URL {
        home.appendingPathComponent(".config/opencode/plugins/notch.js")
    }

    private var ohMyPiDir: URL {
        home.appendingPathComponent(".omp/agent/extensions/notch", isDirectory: true)
    }

    private var ohMyPiProfilesDir: URL {
        home.appendingPathComponent(".omp/profiles", isDirectory: true)
    }

    /// A turn killed by an API error fires StopFailure and never Stop, and a failed tool fires PostToolUseFailure
    /// and never PostToolUse. Without both, a dead turn reads as working forever.
    private static let claudeHookEvents = [
        "Notification",
        "Stop",
        "StopFailure",
        "SessionStart",
        "SessionEnd",
        "UserPromptSubmit",
        "PreToolUse",
        "PostToolUse",
        "PostToolUseFailure",
    ]
    /// Blocks on the user's decision, so it gets a longer timeout.
    private static let claudePermissionEvent = "PermissionRequest"
    private static var claudeAllHookEvents: [String] {
        claudeHookEvents + [claudePermissionEvent]
    }

    private static let codexHookEvents = [
        "PermissionRequest",
        "PostToolUse",
        "SessionStart",
        "Stop",
        "UserPromptSubmit",
    ]
    /// The launcher binary and the legacy `--agent-hook` flag. The bare substring "agent-hook" would match a user
    /// hook such as ~/bin/my-agent-hook.sh.
    private static let hookMarkers = ["notch-agent-hook", "--agent-hook"]

    private static func isOurHookCommand(_ command: String) -> Bool {
        hookMarkers.contains { command.contains($0) }
    }

    private func launcherCommand(source: String?) -> String {
        let suffix = source.map { " --source \($0)" } ?? ""
        return "/bin/sh -c '[ -x \"$HOME/.notch/bin/notch-agent-hook\" ] && \"$HOME/.notch/bin/notch-agent-hook\"\(suffix); exit 0'"
    }

    /// Records the app's current bundle path, so the config never names a volatile one.
    package func writeBridge() throws {
        try FileManager.default.createDirectory(
            at: bridgeDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]
        )
        try bridgeScript.write(to: bridgeURL, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: bridgeURL.path)
        try? (Bundle.main.bundlePath + "\n").write(to: appPathCacheURL, atomically: true, encoding: .utf8)
    }

    private var bridgeScript: String {
        """
        #!/bin/sh
        # notch agent hook launcher (auto-generated, do not edit)
        # Prefer the lightweight bundled tool; fall back to the app's --agent-hook.
        run() {
          app="$1"; shift
          [ -x "$app/Contents/Resources/notch-hook" ] && exec "$app/Contents/Resources/notch-hook" "$@"
          [ -x "$app/Contents/MacOS/Notch" ] && exec "$app/Contents/MacOS/Notch" --agent-hook "$@"
        }
        C="$HOME/.notch/bin/.app-path"
        # read reports EOF (status 1) on a cache with no trailing newline even
        # though it assigned P, so its status must not gate the run: gating it
        # sent every single hook through the mdfind fallback below, which is a
        # Spotlight query per event that then execs whichever indexed copy of the
        # app it happens to find, stale build included.
        [ -f "$C" ] && { read -r P < "$C"; [ -n "$P" ] && run "$P" "$@"; }
        run "/Applications/Notch.app" "$@"
        P="$(/usr/bin/mdfind 'kMDItemCFBundleIdentifier == "com.aquitano.notch"' 2>/dev/null | /usr/bin/head -1)"
        [ -n "$P" ] && { printf '%s\\n' "$P" > "$C"; run "$P" "$@"; }
        exit 0
        """
    }

    /// Requires every event, so an older install is upgraded at launch.
    package func claudeBridgeInstalled() -> Bool {
        hasCommand(
            at: claudeSettingsURL,
            events: Self.claudeAllHookEvents,
            matching: { $0.contains("notch-agent-hook") }
        )
    }

    /// The resolved file's parent: writers replace the file by rename, which a watch on a symlink would miss.
    package var claudeSettingsWatchDirectory: URL {
        resolvedTarget(of: claudeSettingsURL).deletingLastPathComponent()
    }

    package func installClaudeHooks() throws {
        try writeBridge()
        // A stalled connect must not hold up the user's turn for the 60s default.
        try installHooks(
            at: claudeSettingsURL,
            events: Self.claudeHookEvents,
            command: launcherCommand(source: nil),
            timeout: 5
        )
        // Outlasts the client's own 120s wait.
        try installHooks(
            at: claudeSettingsURL,
            events: [Self.claudePermissionEvent],
            command: launcherCommand(source: nil),
            timeout: 150
        )
    }

    package func removeClaudeHooks() throws {
        try removeHooks(at: claudeSettingsURL, events: Self.claudeAllHookEvents)
    }

    package func installCodexHooks() throws {
        try writeBridge()
        try installHooks(
            at: codexHooksURL,
            events: Self.codexHookEvents,
            command: launcherCommand(source: "codex"),
            timeout: 5
        )
    }

    package func removeCodexHooks() throws {
        try removeHooks(at: codexHooksURL, events: Self.codexHookEvents)
    }

    package func installOpenCodePlugin() throws {
        try writeGenerated(Self.openCodePluginJS, to: openCodePluginURL)
    }

    package func removeOpenCodePlugin() throws {
        guard ownership(of: openCodePluginURL) != .foreign else { return }
        try? FileManager.default.removeItem(at: openCodePluginURL)
    }

    package func installOhMyPi() throws {
        // One hand-edited root must not stop the others from being installed or
        // upgraded, so every root is attempted and the first refusal is reported.
        var refusal: Error?
        for dir in ohMyPiExtensionDirs {
            do { try installOhMyPiExtension(at: dir) } catch { refusal = refusal ?? error }
        }
        if let refusal {
            throw refusal
        }
    }

    package func removeOhMyPi() throws {
        for dir in ohMyPiExtensionDirs where ownership(of: dir.appendingPathComponent("index.js")) != .foreign {
            try? FileManager.default.removeItem(at: dir)
        }
    }

    private func installOhMyPiExtension(at dir: URL) throws {
        let indexURL = dir.appendingPathComponent("index.js")
        guard try shouldWrite(indexURL) else { return }
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Self.ohMyPiPackageJSON.write(
            to: dir.appendingPathComponent("package.json"),
            atomically: true,
            encoding: .utf8
        )
        try Self.ohMyPiIndexJS.write(to: indexURL, atomically: true, encoding: .utf8)
    }

    /// omp loads extensions from `~/.omp/agent` and from each profile's agent root. Creating a profile is the user's
    /// business.
    private var ohMyPiExtensionDirs: [URL] {
        let fm = FileManager.default
        let profiles = (try? fm.contentsOfDirectory(
            at: ohMyPiProfilesDir, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]
        )) ?? []
        let profileRoots = profiles
            .map { $0.appendingPathComponent("agent", isDirectory: true) }
            .filter { isDirectory($0) }
            .map { $0.appendingPathComponent("extensions/notch", isDirectory: true) }
        return [ohMyPiDir] + profileRoots
    }

    /// The revision in the marker line is what makes a template fix reach files an older build installed.
    private enum Ownership {
        case missing
        case current
        case stale
        case foreign
    }

    private func ownership(of url: URL) -> Ownership {
        guard FileManager.default.fileExists(atPath: url.path) else { return .missing }
        // Unreadable counts as the user's: refusing to touch it is the safe read.
        guard let head = Self.head(of: url), head.hasPrefix(Self.markerPrefix) else { return .foreign }
        return head.hasPrefix(Self.marker) ? .current : .stale
    }

    private func shouldWrite(_ url: URL) throws -> Bool {
        switch ownership(of: url) {
        case .current: return false
        case .missing, .stale: return true
        case .foreign: throw InstallerError.pluginNotOurs(path: url.path)
        }
    }

    private func writeGenerated(_ contents: String, to url: URL) throws {
        guard try shouldWrite(url) else { return }
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(), withIntermediateDirectories: true
        )
        try contents.write(to: url, atomically: true, encoding: .utf8)
    }

    private static func head(of url: URL) -> String? {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        guard let data = try? handle.read(upToCount: 256) else { return nil }
        return String(decoding: data, as: UTF8.self)
    }

    private func isDirectory(_ url: URL) -> Bool {
        var isDir: ObjCBool = false
        return FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir) && isDir.boolValue
    }

    package func installClaudeUsage() throws {
        try writeBridge()
        try mutateSettings(at: claudeSettingsURL) { root in
            let existing = root["statusLine"] as? [String: Any]
            let currentCommand = existing?["command"] as? String ?? ""
            if currentCommand.contains("notch-statusline") {
                // Refresh the wrapper against the recorded original; the on-disk snapshot may be gone.
                try writeStatusLineWrapper(original: savedOriginalCommand(from: root))
                return false
            }

            if let existing {
                try writeJSONFile(existing, to: statusLineOrigURL)
            } else {
                try? FileManager.default.removeItem(at: statusLineOrigURL)
            }
            root[Self.statusLineBackupKey] = existing ?? NSNull()
            try writeStatusLineWrapper(original: currentCommand.isEmpty ? nil : currentCommand)

            var line = existing ?? [:]
            line["type"] = "command"
            line["command"] = statusLineURL.path
            root["statusLine"] = line
            return true
        }
    }

    package func removeClaudeUsage() throws {
        try mutateSettings(at: claudeSettingsURL) { root in
            guard let line = root["statusLine"] as? [String: Any],
                  (line["command"] as? String)?.contains("notch-statusline") == true else { return false }
            if let original = savedOriginal(from: root) {
                root["statusLine"] = original
            } else {
                // Either there was no statusLine to restore, or its snapshot is gone.
                // Leaving ours would point at a file we're about to delete.
                root["statusLine"] = nil
            }
            root[Self.statusLineBackupKey] = nil
            return true
        }
        try? FileManager.default.removeItem(at: statusLineURL)
        try? FileManager.default.removeItem(at: statusLineOrigURL)
    }

    private func writeStatusLineWrapper(original: String?) throws {
        try FileManager.default.createDirectory(
            at: bridgeDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]
        )
        // "true" when the user had no status line.
        let runOriginal = original.map { "printf '%s' \"$in\" | \($0)" } ?? "true"
        let script = """
        #!/bin/sh
        # notch-statusline (auto-generated, do not edit) — tee rate_limits, then run the original
        in="$(cat)"
        printf '%s' "$in" | "$HOME/.notch/bin/notch-agent-hook" --source statusline >/dev/null 2>&1 &
        \(runOriginal)
        """
        try script.write(to: statusLineURL, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: statusLineURL.path)
    }

    private func savedOriginal(from root: [String: Any]) -> [String: Any]? {
        if let fromFile = readJSONFile(statusLineOrigURL) {
            return fromFile
        }
        return root[Self.statusLineBackupKey] as? [String: Any]
    }

    private func savedOriginalCommand(from root: [String: Any]) -> String? {
        savedOriginal(from: root)?["command"] as? String
    }

    private func writeJSONFile(_ object: [String: Any], to url: URL) throws {
        let data = try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted])
        try data.write(to: url, options: .atomic)
    }

    private func readJSONFile(_ url: URL) -> [String: Any]? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    private func installHooks(at url: URL, events: [String], command: String, timeout: Int) throws {
        try mutateSettings(at: url) { root in
            var hooks: [String: Any]
            switch root["hooks"] {
            case .none: hooks = [:]
            case let existing as [String: Any]: hooks = existing
            default: throw InstallerError.unexpectedHooksShape
            }

            for event in events {
                // A malformed value is left alone.
                guard let groups = hooks[event, default: [[String: Any]]()] as? [[String: Any]] else { continue }
                hooks[event] = pruneMarker(from: groups) + [ourGroup(command, timeout: timeout)]
            }
            root["hooks"] = hooks
            return true
        }
    }

    private func removeHooks(at url: URL, events: [String]) throws {
        try mutateSettings(at: url) { root in
            guard var hooks = root["hooks"] as? [String: Any] else { return false }
            for event in events {
                guard let groups = hooks[event] as? [[String: Any]] else { continue }
                let pruned = pruneMarker(from: groups)
                hooks[event] = pruned.isEmpty ? nil : pruned
            }
            root["hooks"] = hooks.isEmpty ? nil : hooks
            return true
        }
    }

    private func hasCommand(
        at url: URL,
        events: [String],
        matching predicate: (String) -> Bool
    ) -> Bool {
        guard let hooks = try? readSettings(at: url)?.root["hooks"] as? [String: Any] else { return false }
        return events.allSatisfy { commands(inEvent: hooks[$0]).contains(where: predicate) }
    }

    private func ourGroup(_ command: String, timeout: Int) -> [String: Any] {
        ["hooks": [["type": "command", "command": command, "timeout": timeout]]]
    }

    /// Prunes single hooks, so a group that also holds a user's hook keeps it.
    private func pruneMarker(from groups: [[String: Any]]) -> [[String: Any]] {
        groups.compactMap { group in
            guard var inner = group["hooks"] as? [[String: Any]] else { return group }
            inner.removeAll { ($0["command"] as? String).map(Self.isOurHookCommand) ?? false }
            if inner.isEmpty {
                return nil
            }
            var pruned = group
            pruned["hooks"] = inner
            return pruned
        }
    }

    /// nil when there is no file yet.
    private func readSettings(at url: URL) throws -> (root: [String: Any], data: Data)? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        guard let data = try? Data(contentsOf: url),
              let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        else { throw InstallerError.settingsUnreadable }
        return (root, data)
    }

    private func mutateSettings(
        at url: URL,
        _ mutation: (inout [String: Any]) throws -> Bool
    ) throws {
        Self.mutationLock.lock()
        defer { Self.mutationLock.unlock() }

        for _ in 0 ..< 4 {
            let current = try readSettings(at: url)
            var root = current?.root ?? [:]
            guard try mutation(&root) else { return }
            do {
                try writeJSON(root, to: url, replacing: current?.data)
                return
            } catch InstallerError.concurrentModification {
                continue
            }
        }
        throw InstallerError.concurrentModification
    }

    private func writeJSON(_ object: [String: Any], to url: URL, replacing expectedData: Data?) throws {
        let data = try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])
        let target = resolvedTarget(of: url)
        try FileManager.default.createDirectory(
            at: target.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        beforeWrite?(target)
        let targetExists = FileManager.default.fileExists(atPath: target.path)
        if let expectedData {
            guard targetExists,
                  let currentData = try? Data(contentsOf: target),
                  currentData == expectedData
            else {
                throw InstallerError.concurrentModification
            }
        } else {
            // `try? Data(contentsOf:)` is also nil for an unreadable file, so check existence separately.
            guard !targetExists else { throw InstallerError.concurrentModification }
        }
        try data.write(to: target, options: .atomic)
    }

    private func resolvedTarget(of url: URL) -> URL {
        let fm = FileManager.default
        var current = url
        for _ in 0 ..< 8 {
            guard let dest = try? fm.destinationOfSymbolicLink(atPath: current.path) else { break }
            if (dest as NSString).isAbsolutePath {
                current = URL(fileURLWithPath: dest).standardizedFileURL
            } else {
                current = current.deletingLastPathComponent()
                    .appendingPathComponent(dest).standardizedFileURL
            }
        }
        return current
    }

    private func commands(inEvent value: Any?) -> [String] {
        guard let groups = value as? [[String: Any]] else { return [] }
        return groups.flatMap { group -> [String] in
            guard let inner = group["hooks"] as? [[String: Any]] else { return [] }
            return inner.compactMap { $0["command"] as? String }
        }
    }

    /// Bump when either template changes, so the next launch rewrites what an older build installed.
    package static let pluginRevision = 2
    private static let markerPrefix = "// notch agent watcher"
    private static let marker = "\(markerPrefix) r\(pluginRevision) — auto-generated, do not edit"

    private static let openCodePluginJS = #"""
    \#(marker)
    import { Socket } from "net";
    import { homedir } from "os";
    import { join } from "path";

    const SOCKET = join(homedir(), ".notch", "agents.sock");

    function send(record) {
      return new Promise((resolve) => {
        let done = false;
        const fin = (ok) => { if (done) return; done = true; try { sock.destroy(); } catch {} resolve(ok); };
        const sock = new Socket();
        sock.on("error", () => fin(false));
        sock.setTimeout(2000, () => fin(false));
        sock.on("connect", () => { try { sock.write(JSON.stringify(record) + "\n"); sock.end(); resolve(true); } catch { fin(false); } });
        sock.connect({ path: SOCKET });
      });
    }

    export default async ({ directory }) => {
      const pid = process.pid;
      const sessions = new Map();
      const roles = new Map();
      const get = (id) => { if (!sessions.has(id)) sessions.set(id, { cwd: directory, prompt: "", response: "", model: "", parent: "" }); return sessions.get(id); };
      const emit = (id, status, extra = {}) => {
        const s = get(id);
        return send({ agent: "openCode", hook: extra.event || status, status, sessionId: id, cwd: s.cwd, pid,
          prompt: s.prompt || undefined, response: s.response || undefined, model: s.model || undefined, tool: extra.tool, parent: s.parent || undefined });
      };
      return {
        event: async ({ event }) => {
          const t = event && event.type;
          const p = (event && event.properties) || {};
          if ((t === "session.created" || t === "session.updated") && p.info && p.info.id) {
            const s = get(p.info.id);
            if (p.info.directory) s.cwd = p.info.directory;
            if (p.info.parentID) s.parent = p.info.parentID;
            if (p.info.time && p.info.time.archived) return emit(p.info.id, "ended", { event: t });
            return emit(p.info.id, "idle", { event: t });
          }
          if (t === "session.deleted" && p.info && p.info.id) { await emit(p.info.id, "ended", { event: t }); sessions.delete(p.info.id); return; }
          if (t === "session.idle" && p.sessionID) return emit(p.sessionID, "finished", { event: t });
          if (t === "message.updated" && p.info && p.info.id) {
            roles.set(p.info.id, { role: p.info.role, sessionID: p.info.sessionID });
            if (p.info.role === "assistant" && p.info.modelID) get(p.info.sessionID).model = p.info.modelID;
            if (p.info.finish === "stop" && p.info.sessionID) return emit(p.info.sessionID, "finished", { event: t });
            return;
          }
          if (t === "message.part.updated" && p.part) {
            const part = p.part;
            if (part.type === "text" && part.messageID) {
              const meta = roles.get(part.messageID);
              if (!meta || !meta.sessionID) return;
              const s = get(meta.sessionID);
              if (meta.role === "user" && part.text) { s.prompt = part.text; return emit(meta.sessionID, "busy", { event: "prompt" }); }
              if (meta.role === "assistant" && part.text) s.response = part.text;
              return;
            }
            if (part.type === "tool" && part.sessionID) {
              const st = part.state && part.state.status;
              if (st === "running" || st === "pending") return emit(part.sessionID, "busy", { event: "tool", tool: part.tool });
              return;
            }
          }
          if (t === "permission.asked" && p.sessionID) return emit(p.sessionID, "waiting", { event: t, tool: p.permission });
          if (t === "permission.replied" && p.sessionID) return emit(p.sessionID, "busy", { event: t });
        },
      };
    };
    """#

    private static let ohMyPiPackageJSON = #"""
    {
      "name": "notch-omp-extension",
      "private": true,
      "type": "module",
      "main": "index.js",
      "omp": { "extensions": ["./index.js"] },
      "pi": { "extensions": ["./index.js"] }
    }
    """#

    private static let ohMyPiIndexJS = #"""
    \#(marker)
    import net from "node:net";
    import os from "node:os";
    import path from "node:path";

    const SOCK = path.join(os.homedir(), ".notch/agents.sock");

    function send(payload) {
      return new Promise((resolve) => {
        let done = false;
        const fin = (ok) => { if (done) return; done = true; resolve(ok); };
        const s = net.connect(SOCK);
        s.on("error", () => fin(false));
        s.on("connect", () => s.end(JSON.stringify(payload) + "\n"));
        s.on("close", () => fin(true));
        setTimeout(() => { try { s.destroy(); } catch {} fin(false); }, 2000).unref();
      });
    }
    function sid(ctx) { return String((ctx && ctx.sessionManager && ctx.sessionManager.getSessionId && ctx.sessionManager.getSessionId()) || "unknown"); }
    function cwd(ctx) { return (ctx && ctx.cwd) || (ctx && ctx.sessionManager && ctx.sessionManager.getCwd && ctx.sessionManager.getCwd()); }
    function text(m) {
      const c = m && m.content;
      if (typeof c === "string") return c || undefined;
      if (!Array.isArray(c)) return undefined;
      const t = c.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text);
      return t.length ? t.join("\n") : undefined;
    }
    function lastAssistant(ms) {
      if (!Array.isArray(ms)) return {};
      for (let i = ms.length - 1; i >= 0; i--) {
        const m = ms[i];
        if (!m || m.role !== "assistant") continue;
        const t = text(m);
        if (!t) continue;
        return { text: t, model: typeof m.model === "string" ? m.model : undefined };
      }
      return {};
    }
    const base = (ctx, hook, status) => ({ agent: "ohMyPi", hook, status, sessionId: sid(ctx), cwd: cwd(ctx), pid: process.pid });
    const safe = (fn) => async (...a) => { try { await fn(...a); } catch {} };

    export default function activate(pi) {
      pi.on("session_start", safe(async (_e, ctx) => send(base(ctx, "session_start", "started"))));
      pi.on("message_start", safe(async (e, ctx) => { if (!e.message || e.message.role !== "user") return; const p = text(e.message); if (!p) return; await send({ ...base(ctx, "prompt", "busy"), prompt: p }); }));
      pi.on("agent_start", safe(async (_e, ctx) => send({ ...base(ctx, "agent_start", "busy"), model: ctx.model && ctx.model.id })));
      pi.on("tool_call", safe(async (e, ctx) => {
        if (e.toolName !== "ask" && e.toolName !== "AskUserQuestion") return;
        const qs = Array.isArray(e.input && e.input.questions) ? e.input.questions : [];
        const msg = qs.map((q) => q && q.question).filter(Boolean).join(" / ");
        await send({ ...base(ctx, "ask", "waiting"), message: msg || undefined });
      }));
      pi.on("tool_result", safe(async (e, ctx) => { if (e.toolName !== "ask" && e.toolName !== "AskUserQuestion") return; await send(base(ctx, "ask_resolved", "busy")); }));
      pi.on("agent_end", safe(async (e, ctx) => { const r = lastAssistant(e.messages); await send({ ...base(ctx, "agent_end", "finished"), response: r.text, model: r.model }); }));
      pi.on("session_shutdown", safe(async (_e, ctx) => send(base(ctx, "session_shutdown", "ended"))));
    }
    """#
}

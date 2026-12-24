import AppKit
import Foundation
import NotchCore

/// Hooks announce every session with its id, the agent's pid and its transcript. The session then lives as long as
/// that process, and its status comes from the transcript plus the latest hook.
/// Bindings are persisted because hooks announce a session once.
@MainActor
final class ClaudeCodeProvider: AgentProviding {
    let kind: AgentKind = .claudeCode

    var onSessions: (([AgentSession]) -> Void)?
    var onEvent: ((AgentEvent) -> Void)?

    private let settings: Settings
    private let installer = AgentConfigInstaller()
    private let processLookup: ProcessLookup
    private let watcher = DirectoryWatcher(path: SessionProbe.projectsRoot.path)
    private let persistence: Persistence
    private let diagnostics: Diagnostics
    private static let bindingsFile = "claude-sessions.json"

    private var sessionsByID: [String: AgentSession] = [:]
    private var bindings: [String: AgentSessionBinding] = [:]
    private var hookState: [String: HookSnapshot] = [:]
    private var hookCwd: [String: String] = [:]
    private var endedSessionIDs: Set<String> = []
    private var lastScan: [ScannedSession] = []
    private var reconcileTask: Task<Void, Never>?
    private var reconcilePending = false
    private var livenessTask: Task<Void, Never>?
    private var reconcileGeneration = 0
    /// So a fresh permission prompt notifies again while the status is already `.needsAttention`.
    private var emittedAttentionAt: [String: Date] = [:]
    private var activationObserver: NSObjectProtocol?

    /// How long a session known only from hooks is kept before it counts as crashed without a SessionEnd.
    private static let graceWindow: TimeInterval = 30
    /// Drops a process that exits mid-turn without a final write or hook.
    private static let livenessRecheck: TimeInterval = 8

    init(processLookup: ProcessLookup, settings: Settings, persistence: Persistence, diagnostics: Diagnostics) {
        self.processLookup = processLookup
        self.settings = settings
        self.persistence = persistence
        self.diagnostics = diagnostics
    }

    var isEnabled: Bool {
        settings.agents.claudeEnabled
    }

    func start() {
        guard isEnabled else { return }
        do {
            // Keep the stable-path launcher current (cheap, local). The config points
            // at that launcher, so it only needs rewriting if it went missing.
            try installer.writeBridge()
            if !installer.claudeBridgeInstalled() {
                try installer.installClaudeHooks()
            }
        } catch {
            diagnostics.report(source: "Claude Code hooks", error)
        }
        // Sessions announced while we were not running are still out there; the
        // first reconcile drops whichever of them have since exited.
        do {
            bindings = try (persistence.load([AgentSessionBinding].self, from: Self.bindingsFile) ?? [])
                .reduce(into: [:]) { $0[$1.sessionId] = $1 }
        } catch {
            diagnostics.report(source: "Claude Code sessions", error)
            bindings = [:]
        }
        beginWatching()
    }

    func stop() {
        // The detached scan does not inherit cancellation. Without the bump it would publish sessions after
        // disable().
        reconcileGeneration += 1
        reconcileTask?.cancel()
        reconcileTask = nil
        reconcilePending = false
        livenessTask?.cancel()
        livenessTask = nil
        watcher.stop()
        if let activationObserver {
            NotificationCenter.default.removeObserver(activationObserver)
            self.activationObserver = nil
        }
        sessionsByID = [:]
        hookState = [:]
        hookCwd = [:]
        endedSessionIDs = []
        emittedAttentionAt = [:]
        lastScan = []
        // Bindings survive a stop: pausing the watch (or quitting the app) must
        // not forget sessions that are still running. `disable()` clears them.
        bindings = [:]
        onSessions?([])
    }

    func enable() throws {
        do {
            try installer.installClaudeHooks()
            settings.agents.claudeEnabled = true
            Log.agents.info("Claude hooks installed")
            beginWatching()
        } catch {
            settings.agents.claudeEnabled = false
            Log.agents.error("Claude hook install failed: \(String(describing: error))")
            throw error
        }
    }

    func disable() {
        settings.agents.claudeEnabled = false
        persistence.removeFile(named: Self.bindingsFile)
        do {
            try installer.removeClaudeHooks()
            Log.agents.info("Claude hooks removed")
        } catch {
            Log.agents.error("Claude hook removal failed: \(String(describing: error))")
        }
        stop()
    }

    private func beginWatching() {
        watcher.start { [weak self] _ in
            Task { @MainActor in self?.scheduleReconcile() }
        }
        if activationObserver == nil {
            activationObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.scheduleReconcile() }
            }
        }
        Task { [weak self] in await self?.reconcile() }
    }

    func refresh() {
        guard isEnabled else { return }
        Task { [weak self] in await self?.reconcile() }
    }

    func ingest(_ envelope: HookEnvelope, pid _: pid_t) {
        // A still-running claude keeps its hooks loaded after the user toggles the
        // integration off; without this guard its envelopes resurrect sessions
        // while the feature is disabled.
        guard isEnabled else { return }
        guard let sid = envelope.sessionId else { scheduleReconcile(); return }
        if let cwd = envelope.cwd {
            hookCwd[sid] = cwd
        }
        bind(envelope, to: sid)
        if envelope.hook == "SessionEnd" {
            // Drop hookCwd too: expiry is derived from hookState.keys, so a cwd left behind would never be removed.
            endedSessionIDs.insert(sid)
            hookState[sid] = nil
            hookCwd[sid] = nil
            if bindings.removeValue(forKey: sid) != nil {
                persistBindings()
            }
        } else {
            endedSessionIDs.remove(sid)
            hookState[sid] = HookSnapshot(
                name: envelope.hook, time: Date(), message: envelope.message,
                tool: envelope.tool, requestId: envelope.requestId,
                notificationType: envelope.notificationType
            )
        }
        rebuild()
        scheduleReconcile()
    }

    /// Only the identity is taken here; `SessionProbe` fills in terminal details off the main actor.
    /// The pid is re-read on every hook: `/clear` and `--continue` reuse a process across session ids, and a session
    /// id can outlive its process.
    private func bind(_ envelope: HookEnvelope, to sid: String) {
        guard let pid = envelope.pid, pid > 0, let cwd = envelope.cwd else { return }
        // Notification payloads don't always carry the transcript path; keep the
        // one an earlier hook gave us rather than dropping the binding.
        guard let transcript = envelope.transcriptPath ?? bindings[sid]?.transcriptPath else { return }

        if var existing = bindings[sid], existing.pid == pid {
            guard existing.cwd != cwd || existing.transcriptPath != transcript else { return }
            // A session can move (`/add-dir`, a compaction writing on): keep the
            // identity, take the newer facts.
            existing.cwd = cwd
            existing.transcriptPath = transcript
            bindings[sid] = existing
            persistBindings()
            return
        }
        guard let startedAt = processLookup.startDate(of: pid) else { return }
        bindings[sid] = AgentSessionBinding(
            sessionId: sid, pid: pid, startedAt: startedAt.timeIntervalSince1970,
            cwd: cwd, transcriptPath: transcript
        )
        persistBindings()
    }

    /// A hook that landed while the probe ran keeps its newer binding.
    private func adopt(_ probed: [AgentSessionBinding], from snapshot: [AgentSessionBinding]) {
        let survivors = Set(probed.map(\.sessionId))
        for binding in snapshot where !survivors.contains(binding.sessionId) {
            if bindings[binding.sessionId]?.pid == binding.pid {
                bindings[binding.sessionId] = nil
            }
        }
        for binding in probed where bindings[binding.sessionId]?.pid == binding.pid {
            bindings[binding.sessionId] = binding
        }
        persistBindings()
    }

    private func persistBindings() {
        persistence.save(Array(bindings.values), to: Self.bindingsFile)
    }

    /// Coalesces from the first event. Rescheduling on each one starves while an agent writes its transcript.
    private func scheduleReconcile() {
        guard !reconcilePending else { return }
        reconcilePending = true
        reconcileTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(200))
            guard let self else { return }
            self.reconcilePending = false
            guard !Task.isCancelled else { return }
            await self.reconcile()
        }
    }

    private func reconcile() async {
        guard isEnabled else { return }
        reconcileGeneration += 1
        let generation = reconcileGeneration
        let probe = SessionProbe(lookup: processLookup)
        let snapshot = Array(bindings.values)
        let result = await Task.detached(priority: .utility) {
            probe.probe(snapshot)
        }.value
        // Superseded by a newer reconcile, or disabled while the detached probe ran.
        guard isEnabled, generation == reconcileGeneration else { return }
        adopt(result.bindings, from: snapshot)
        lastScan = result.sessions
        rebuild()
    }

    private func rebuild() {
        let outcome = SessionReconciler.reconcile(SessionReconciler.Inputs(
            scan: lastScan, hookState: hookState, hookCwd: hookCwd,
            endedSessionIDs: endedSessionIDs, previous: sessionsByID,
            emittedAttentionAt: emittedAttentionAt, now: Date(), graceWindow: Self.graceWindow
        ))

        for sid in outcome.expiredHookIDs {
            hookState[sid] = nil
            hookCwd[sid] = nil
        }
        emittedAttentionAt = outcome.emittedAttentionAt
        for event in outcome.events {
            onEvent?(event)
        }
        sessionsByID = outcome.sessions
        onSessions?(Array(outcome.sessions.values))

        // A SessionEnd tombstone is only needed while the process is still winding
        // down in the scan; once it's gone, forget it so the set stays bounded.
        endedSessionIDs.formIntersection(Set(lastScan.map(\.sessionId)))
        scheduleLivenessRecheck(busy: outcome.sessions.values.contains { $0.status.isBusy })
    }

    private func scheduleLivenessRecheck(busy: Bool) {
        livenessTask?.cancel()
        guard busy else { livenessTask = nil; return }
        livenessTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(Self.livenessRecheck))
            guard !Task.isCancelled, let self else { return }
            await self.reconcile()
        }
    }
}

/// Captured at hook time, while the process tree is alive and the environment readable. Pids get reused, so the
/// start time rides along. Persisted because hooks announce a session once.
struct AgentSessionBinding: Codable, Sendable, Equatable {
    let sessionId: String
    let pid: pid_t
    /// Epoch seconds and not a `Date`: the shared JSON coder rounds dates to whole seconds, and a rounded start time
    /// would no longer match the process.
    let startedAt: TimeInterval
    var cwd: String
    var transcriptPath: String

    var focusURL: String?
    var terminalName: String?
    var herdrPaneID: String?
    var t3Thread: T3ThreadRef?
    /// `terminalResolved` records that we tried: a detached session has none, and retrying would walk the ancestry
    /// on every reconcile.
    var terminalBundleID: String?
    var terminalResolved = false
}

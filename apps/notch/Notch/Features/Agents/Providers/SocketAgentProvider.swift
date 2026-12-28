import AppKit
import Darwin
import Foundation
import NotchCore

/// Serves every agent whose client sends a normalized `status`. Liveness is the reporting process's pid when the
/// client runs inside the agent, and staleness when it is a short-lived hook.
@MainActor
final class SocketAgentProvider: AgentProviding {
    enum Liveness { case processPid, staleness }

    let kind: AgentKind
    var onSessions: (([AgentSession]) -> Void)?
    var onEvent: ((AgentEvent) -> Void)?

    private let settings: Settings
    private let enabledKey: ReferenceWritableKeyPath<Settings, Bool>
    private let liveness: Liveness
    private let install: () throws -> Void
    private let uninstall: () throws -> Void

    private var sessions: [String: AgentSession] = [:]
    private var pruneTask: Task<Void, Never>?
    private static let staleAfter: TimeInterval = 30 * 60
    /// A process killed mid-turn never sends "ended".
    private static let livenessRecheck: TimeInterval = 8

    init(
        kind: AgentKind,
        liveness: Liveness,
        settings: Settings,
        enabledKey: ReferenceWritableKeyPath<Settings, Bool>,
        install: @escaping () throws -> Void,
        uninstall: @escaping () throws -> Void
    ) {
        self.kind = kind
        self.liveness = liveness
        self.settings = settings
        self.enabledKey = enabledKey
        self.install = install
        self.uninstall = uninstall
    }

    var isEnabled: Bool {
        settings[keyPath: enabledKey]
    }

    func start() {
        guard isEnabled else { return }
        // Upgrades a plugin an older build installed; a hand-edited one is refused
        // (and the failure ignored here — the user's file stays as they left it).
        try? install()
    }

    func stop() {
        pruneTask?.cancel()
        pruneTask = nil
        sessions = [:]
        onSessions?([])
    }

    func enable() throws {
        do {
            try install()
            settings[keyPath: enabledKey] = true
            Log.agents.info("\(self.kind.rawValue) integration installed")
        } catch {
            settings[keyPath: enabledKey] = false
            Log.agents.error("\(self.kind.rawValue) enable failed: \(String(describing: error))")
            throw error
        }
    }

    func disable() {
        settings[keyPath: enabledKey] = false
        try? uninstall()
        stop()
    }

    func refresh() {
        guard isEnabled else { return }
        prune()
        publish()
    }

    func ingest(_ envelope: HookEnvelope, pid: pid_t) {
        // A running agent keeps its plugin loaded after the toggle goes off.
        guard isEnabled else { return }
        guard let sid = envelope.sessionId else { return }
        let raw = envelope.status ?? "busy"

        if raw == "ended" {
            if let gone = sessions.removeValue(forKey: sid) {
                onEvent?(AgentEvent(kind: .ended, session: gone, message: nil))
            }
            publish()
            return
        }

        let previous = sessions[sid]
        var session = previous ?? AgentSession(
            id: sid, kind: kind, project: agentProjectName(envelope.cwd ?? envelope.project),
            cwd: envelope.cwd, status: .idle, startedAt: Date(), lastActivity: Date()
        )
        session.status = mapStatus(raw, tool: envelope.tool)
        session.activityVerb = session.status.isBusy
            ? (envelope.tool.map(agentToolVerb) ?? (session.status == .running ? "Thinking" : nil))
            : nil
        if let cwd = envelope.cwd {
            session.cwd = cwd; session.project = agentProjectName(cwd)
        } else if let project = envelope.project {
            session.project = project
        }
        session.lastActivity = Date()
        if liveness == .processPid, pid > 0 {
            session.pid = pid
        }
        if let prompt = envelope.prompt, !prompt.isEmpty {
            session.lastPrompt = agentClip(prompt)
        }
        if let response = envelope.response, !response.isEmpty {
            session.lastResponse = agentClip(response)
        }
        if let model = envelope.model, !model.isEmpty {
            session.detail = model
        }
        if let parent = envelope.parent, !parent.isEmpty {
            session.parentSessionID = parent
        }

        emitEvents(sid: sid, previous: previous, session: session, message: envelope.message)
        sessions[sid] = session
        prune()
        publish()
        scheduleLivenessRecheck()
    }

    private func mapStatus(_ raw: String, tool: String?) -> AgentStatus {
        switch raw {
        case "started", "busy": tool.map(Self.toolStatus) ?? .running
        case "tool": tool.map(Self.toolStatus) ?? .tool
        case "editing": .editing
        case "idle": .idle
        case "finished": .finished
        case "waiting", "needs_attention": .needsAttention
        default: .running
        }
    }

    private static func toolStatus(_ tool: String) -> AgentStatus {
        let edit: Set = ["edit", "write", "apply_patch", "multiedit", "str_replace_editor", "notebookedit"]
        return edit.contains(tool.lowercased()) ? .editing : .tool
    }

    private func emitEvents(sid _: String, previous: AgentSession?, session: AgentSession, message: String?) {
        if session.status == .needsAttention {
            // Each transition into attention is distinct; the notifier rate-limits.
            if previous?.status != .needsAttention {
                onEvent?(AgentEvent(kind: .needsAttention, session: session, message: message ?? session.lastPrompt))
            }
            return
        }
        guard let previous else {
            onEvent?(AgentEvent(kind: .started, session: session, message: nil))
            return
        }
        if previous.status != session.status, session.status == .finished {
            onEvent?(AgentEvent(kind: .finished, session: session, message: nil))
        }
    }

    private func prune() {
        let now = Date()
        for (sid, session) in Array(sessions) {
            switch liveness {
            case .processPid:
                if let pid = session.pid {
                    if !Self.isAlive(pid) {
                        remove(sid, session)
                    }
                } else if now.timeIntervalSince(session.lastActivity) > Self.staleAfter {
                    // No pid to check (peer pid was 0): fall back to staleness so it
                    // can't live forever.
                    remove(sid, session)
                }
            case .staleness:
                if now.timeIntervalSince(session.lastActivity) > Self.staleAfter {
                    remove(sid, session)
                }
            }
        }
    }

    private func remove(_ sid: String, _ session: AgentSession) {
        sessions[sid] = nil
        onEvent?(AgentEvent(kind: .ended, session: session, message: nil))
    }

    /// Staleness ages sessions out once; pid liveness re-arms until nothing is busy.
    private func scheduleLivenessRecheck() {
        pruneTask?.cancel()
        switch liveness {
        case .staleness:
            pruneTask = Task { [weak self] in
                try? await Task.sleep(for: .seconds(Self.staleAfter + 1))
                guard !Task.isCancelled, let self else { return }
                self.prune()
                self.publish()
            }
        case .processPid:
            guard sessions.values.contains(where: { $0.status.isBusy }) else {
                pruneTask = nil
                return
            }
            pruneTask = Task { [weak self] in
                try? await Task.sleep(for: .seconds(Self.livenessRecheck))
                guard !Task.isCancelled, let self else { return }
                self.prune()
                self.publish()
                self.scheduleLivenessRecheck()
            }
        }
    }

    private func publish() {
        onSessions?(Array(sessions.values))
    }

    private static func isAlive(_ pid: pid_t) -> Bool {
        kill(pid, 0) == 0 || errno == EPERM
    }
}

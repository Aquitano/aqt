import AppKit
import NotchCore
import SwiftUI

@MainActor
@Observable
final class AgentManager {
    private(set) var sessions: [AgentSession] = []
    /// Busy or waiting on the user.
    var pillSessions: [AgentSession] {
        sessions.filter { $0.status.isBusy || $0.status == .needsAttention }
    }

    private(set) var usage: AgentUsage?
    private(set) var integrationError: String?
    private(set) var permissionRequests: [String: PendingAgentPermission] = [:]

    private let activities: ActivityManager
    private let settings: Settings
    private let persistence: Persistence
    private let diagnostics: Diagnostics
    let notifier: AgentNotifier
    private let hookGuard: HookGuard

    private let socketServer = AgentSocketServer()
    private let processLookup = ProcessLookup()
    private var providers: [AgentProviding] = []
    private var sessionsByKind: [AgentKind: [AgentSession]] = [:]
    private var permissionDeadlineTasks: [String: Task<Void, Never>] = [:]
    private var permissionCleanupTasks: [String: Task<Void, Never>] = [:]
    private var permissionApprovalObserver: Task<Void, Never>?
    private var streamTask: Task<Void, Never>?
    private var streamGeneration = 0

    /// Count, status and project, so the pill re-pops on a real change and not on every transcript write.
    private var pillSignature: String?

    private var isRunning = false

    init(activities: ActivityManager, settings: Settings, persistence: Persistence, diagnostics: Diagnostics) {
        self.activities = activities
        self.settings = settings
        self.persistence = persistence
        self.diagnostics = diagnostics
        let notifier = AgentNotifier(activities: activities, settings: settings)
        self.notifier = notifier
        self.hookGuard = HookGuard(notifier: notifier)
        self
            .permissionApprovalObserver = watch(
                initial: false,
                { settings.agents.permissionApproval }
            ) { [weak self] enabled in
                if !enabled {
                    self?.disablePermissionResponses()
                }
            }
    }

    func start() {
        guard settings.agents.enabled, !isRunning else { return }
        configureProvidersIfNeeded()
        isRunning = true

        providers.forEach { $0.start() }
        if settings.agents.claudeEnabled {
            hookGuard.start()
        }

        // One consumer routes envelopes in arrival order. With a task per envelope, PostToolUse and Stop could swap
        // and leave the session stuck on "Thinking".
        streamGeneration += 1
        let generation = streamGeneration
        let (stream, continuation) = AsyncStream.makeStream(of: (HookEnvelope, pid_t).self)
        socketServer.start { [continuation] envelope, pid in
            continuation.yield((envelope, pid))
        } onPermissionTimeout: { [weak self] requestId in
            Task { @MainActor in
                guard let self, self.streamGeneration == generation else { return }
                self.permissionTimedOut(requestId)
            }
        }
        streamTask = Task { @MainActor [weak self] in
            for await (envelope, pid) in stream {
                guard let self, self.streamGeneration == generation else { return }
                self.route(envelope, pid: pid)
            }
        }

        if settings.agents.usageLimits {
            do {
                try AgentConfigInstaller().installClaudeUsage()
            } catch {
                diagnostics.report(source: "Claude usage limits", error)
            }
        }
    }

    func stop() {
        guard isRunning else { return }
        isRunning = false
        streamGeneration += 1
        streamTask?.cancel()
        streamTask = nil
        socketServer.stop()
        providers.forEach { $0.stop() }
        hookGuard.stop()

        permissionDeadlineTasks.values.forEach { $0.cancel() }
        permissionDeadlineTasks = [:]
        permissionCleanupTasks.values.forEach { $0.cancel() }
        permissionCleanupTasks = [:]
        permissionRequests = [:]
        sessionsByKind = [:]
        sessions = []
        usage = nil
        syncPill()
    }

    func setWatchingEnabled(_ enabled: Bool) {
        settings.agents.enabled = enabled
        if enabled {
            start()
        } else {
            stop()
        }
    }

    private func configureProvidersIfNeeded() {
        guard providers.isEmpty else { return }
        let installer = AgentConfigInstaller()
        providers = [
            ClaudeCodeProvider(
                processLookup: processLookup,
                settings: settings,
                persistence: persistence,
                diagnostics: diagnostics
            ),
            // Codex hooks are short-lived subprocesses (pid unreliable) -> age out by staleness.
            SocketAgentProvider(
                kind: .codex, liveness: .staleness,
                settings: settings, enabledKey: \.agents.codexEnabled,
                install: { try installer.installCodexHooks() }, uninstall: { try installer.removeCodexHooks() }
            ),
            // OpenCode/oh-my-pi report from inside the agent process -> prune by live pid.
            SocketAgentProvider(
                kind: .openCode, liveness: .processPid,
                settings: settings, enabledKey: \.agents.openCodeEnabled,
                install: { try installer.installOpenCodePlugin() }, uninstall: { try installer.removeOpenCodePlugin() }
            ),
            SocketAgentProvider(
                kind: .ohMyPi, liveness: .processPid,
                settings: settings, enabledKey: \.agents.ohMyPiEnabled,
                install: { try installer.installOhMyPi() }, uninstall: { try installer.removeOhMyPi() }
            ),
            T3CodeProvider(settings: settings),
        ]
        for provider in providers {
            let kind = provider.kind
            provider.onSessions = { [weak self] sessions in
                self?.updateSessions(sessions, for: kind)
            }
            provider.onEvent = { [weak self] event in
                guard let self, self.isRunning else { return }
                self.notifier.notify(event)
            }
        }
        // Clearing removes only a drift report, never an unrelated enable error.
        if let t3 = providers.compactMap({ $0 as? T3CodeProvider }).first {
            t3.onDrift = { [weak self] message in
                guard let self else { return }
                if let message {
                    self.integrationError = message
                } else if self.integrationError?.hasPrefix("T3 Code protocol") == true {
                    self.integrationError = nil
                }
            }
        }
    }

    func setUsageLimits(_ enabled: Bool) {
        let installer = AgentConfigInstaller()
        integrationError = nil
        do {
            if enabled {
                try installer.installClaudeUsage()
                settings.agents.usageLimits = true
            } else {
                settings.agents.usageLimits = false
                try installer.removeClaudeUsage()
                usage = nil
            }
        } catch {
            settings.agents.usageLimits = false
            integrationError = "Couldn't update Claude usage limits: \(error.localizedDescription)"
            Log.agents.error("usage-limits toggle failed: \(String(describing: error))")
        }
    }

    func provider(for kind: AgentKind) -> AgentProviding? {
        providers.first { $0.kind == kind }
    }

    var availableKinds: [AgentKind] {
        providers.map(\.kind)
    }

    func isInstalled(_ kind: AgentKind) -> Bool {
        CLIDetector().isInstalled(kind)
    }

    func jumpToTerminal(_ session: AgentSession) {
        // A t3 row is a thread on a (possibly remote) server: there is no local
        // process to walk, and its cwd is a path on that machine, so matching it
        // locally would raise some unrelated terminal.
        if session.kind == .t3code {
            guard let deepLink = session.t3Thread?.deepLink else { return }
            NSWorkspace.shared.open(deepLink)
            return
        }
        TerminalJumper(processLookup: processLookup)
            .jump(
                toPID: session.pid, cwd: session.cwd,
                focusURL: session.terminalFocusURL, herdrPaneID: session.herdrPaneID,
                t3Thread: session.t3Thread
            )
    }

    /// SIGTERM alone does not land: the agent's graceful exit waits on the tty that died under it. The transcript is
    /// written as it goes, so it survives SIGKILL.
    func terminate(_ session: AgentSession) {
        guard let pid = session.pid, pid > 0 else { return }
        let startedAt = processLookup.startDate(of: pid)
        kill(pid, SIGTERM)
        Log.agents.notice("quit detached session \(session.id, privacy: .public) (pid \(pid))")
        refresh()

        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(3))
            guard let self else { return }
            // Matching start date, not just a live pid: a recycled number must
            // never take the kill meant for the agent.
            guard let startedAt, self.processLookup.startDate(of: pid) == startedAt else { return }
            kill(pid, SIGKILL)
            Log.agents.notice("pid \(pid) ignored SIGTERM, sent SIGKILL")
            self.refresh()
        }
    }

    func jumpToTerminal(_ pending: PendingAgentPermission) {
        TerminalJumper(processLookup: processLookup)
            .jump(toPID: pending.pid, cwd: pending.cwd)
    }

    func refresh() {
        guard isRunning else { return }
        providers.forEach { $0.refresh() }
    }

    func isEnabled(_ kind: AgentKind) -> Bool {
        provider(for: kind)?.isEnabled ?? false
    }

    func setEnabled(_ enabled: Bool, for kind: AgentKind) {
        guard let provider = provider(for: kind) else { return }
        integrationError = nil
        if enabled {
            do {
                try provider.enable()
            } catch {
                integrationError = "Couldn't enable \(kind.displayName): \(error.localizedDescription)"
            }
        } else {
            provider.disable()
        }
        // The guard follows the integration's real state, so a failed enable
        // leaves it off rather than watching hooks that were never installed.
        if kind == .claudeCode {
            if provider.isEnabled {
                hookGuard.start()
            } else {
                hookGuard.stop()
            }
        }
    }

    func pairT3(link: String) async {
        guard let provider = provider(for: .t3code) as? T3CodeProvider else { return }
        integrationError = nil
        do {
            try await provider.pair(link: link)
        } catch {
            integrationError = "Couldn't connect to T3 Code: \(error.localizedDescription)"
        }
    }

    var t3Environments: [T3Environment] {
        (provider(for: .t3code) as? T3CodeProvider)?.environments ?? []
    }

    func removeT3Environment(id: String) {
        (provider(for: .t3code) as? T3CodeProvider)?.removeEnvironment(id: id)
    }

    private func route(_ envelope: HookEnvelope, pid: pid_t) {
        guard isRunning else { return }
        if envelope.status == "usage" {
            usage = AgentUsage(
                fiveHourUsedPercent: envelope.fiveHourUsed ?? 0,
                sevenDayUsedPercent: envelope.sevenDayUsed ?? 0,
                fiveHourResetsAt: envelope.fiveHourResetsAt.map { Date(timeIntervalSince1970: $0) },
                sevenDayResetsAt: envelope.sevenDayResetsAt.map { Date(timeIntervalSince1970: $0) }
            )
            return
        }
        guard let kind = AgentKind(rawValue: envelope.agent) else { return }
        if envelope.hook == "PermissionRequest", let requestId = envelope.requestId,
           !AgentFeatures.permissionApproval
        {
            // Approval is switched off build-wide: release the blocked hook at
            // once so the agent falls back to its own terminal prompt, and skip
            // the card bookkeeping entirely.
            if kind == .claudeCode {
                socketServer.respond(requestId: requestId, decision: "ask")
            }
        } else if envelope.hook == "PermissionRequest", let requestId = envelope.requestId {
            let request = AgentPermissionWireValidator.validated(
                envelope.permission, matchingRequestId: requestId
            )
            let receivedAt = Date()
            let canRespond = kind == .claudeCode && settings.agents.permissionApproval
            let deadline = min(
                request?.replyDeadline ?? receivedAt.addingTimeInterval(120),
                receivedAt.addingTimeInterval(120)
            )
            let risk = request.map {
                PermissionRiskClassifier.classify(request: $0, cwd: envelope.cwd)
            } ?? AgentPermissionRisk(level: .unknown, reasons: [.missingEvidence])
            permissionRequests[requestId] = PendingAgentPermission(
                id: requestId,
                kind: kind, sessionId: envelope.sessionId, cwd: envelope.cwd, pid: pid,
                request: request,
                risk: risk, receivedAt: receivedAt, replyDeadline: deadline,
                canRespond: canRespond, state: canRespond ? .pending : .expired
            )
            if canRespond {
                schedulePermissionDeadline(requestId, deadline: deadline)
            } else {
                if kind == .claudeCode {
                    socketServer.respond(requestId: requestId, decision: "ask")
                }
                schedulePermissionCleanup(requestId, after: 12)
            }
        }
        provider(for: kind)?.ingest(envelope, pid: pid)
    }

    /// On delivery, feeds a synthetic hook so the row leaves needs-attention without waiting for Claude's next one.
    func respondToPermission(requestId: String, decision: AgentPermissionDecision) {
        guard AgentFeatures.permissionApproval,
              settings.agents.permissionApproval,
              var pending = permissionRequests[requestId],
              let next = AgentPermissionStateMachine.transition(
                  from: pending.state, event: .respond(decision)
              ) else { return }
        pending.state = next
        permissionRequests[requestId] = pending
        permissionDeadlineTasks[requestId]?.cancel()
        permissionDeadlineTasks[requestId] = nil
        let generation = streamGeneration
        socketServer.respond(requestId: requestId, decision: decision.rawValue) { [weak self] delivered in
            Task { @MainActor in
                guard let self, self.isRunning,
                      self.streamGeneration == generation else { return }
                guard var current = self.permissionRequests[requestId] else { return }
                if delivered {
                    guard let state = AgentPermissionStateMachine.transition(
                        from: current.state, event: .delivered
                    ) else { return }
                    current.state = state
                    self.permissionRequests[requestId] = current
                    if let sessionId = current.sessionId {
                        self.provider(for: current.kind)?.ingest(HookEnvelope(
                            agent: current.kind.rawValue, hook: "PermissionResolved",
                            sessionId: sessionId, cwd: current.cwd, pid: current.pid
                        ), pid: current.pid)
                    }
                    self.schedulePermissionCleanup(requestId, after: 3)
                } else {
                    guard let state = AgentPermissionStateMachine.transition(
                        from: current.state, event: .deliveryFailed
                    ) else { return }
                    current.state = state
                    self.permissionRequests[requestId] = current
                    self.publishPermissionTimeout(current)
                    self.schedulePermissionCleanup(requestId, after: 5)
                }
            }
        }
    }

    private func permissionTimedOut(_ requestId: String) {
        guard isRunning, var pending = permissionRequests[requestId],
              let state = AgentPermissionStateMachine.transition(
                  from: pending.state, event: .expire
              ) else { return }
        pending.state = state
        permissionRequests[requestId] = pending
        publishPermissionTimeout(pending)
        schedulePermissionCleanup(requestId, after: 8)
    }

    private func publishPermissionTimeout(_ pending: PendingAgentPermission) {
        guard let sessionId = pending.sessionId else { return }
        provider(for: pending.kind)?.ingest(HookEnvelope(
            agent: pending.kind.rawValue, hook: "PermissionTimedOut", sessionId: sessionId,
            cwd: pending.cwd, pid: pending.pid
        ), pid: pending.pid)
    }

    private func schedulePermissionDeadline(_ requestId: String, deadline: Date) {
        permissionDeadlineTasks[requestId]?.cancel()
        permissionDeadlineTasks[requestId] = Task { @MainActor [weak self] in
            let delay = max(0, deadline.timeIntervalSinceNow)
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self else { return }
            self.socketServer.respond(requestId: requestId, decision: "ask")
            self.permissionTimedOut(requestId)
            self.permissionDeadlineTasks[requestId] = nil
        }
    }

    private func schedulePermissionCleanup(_ requestId: String, after delay: TimeInterval) {
        permissionCleanupTasks[requestId]?.cancel()
        permissionCleanupTasks[requestId] = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self else { return }
            self.permissionRequests[requestId] = nil
            self.permissionCleanupTasks[requestId] = nil
        }
    }

    private func disablePermissionResponses() {
        let pendingIds = permissionRequests.compactMap { $0.value.state == .pending ? $0.key : nil }
        for requestId in pendingIds {
            guard var pending = permissionRequests[requestId] else { continue }
            if pending.kind == .claudeCode {
                socketServer.respond(requestId: requestId, decision: "ask")
            }
            pending.state = .expired
            permissionRequests[requestId] = pending
            permissionDeadlineTasks[requestId]?.cancel()
            permissionDeadlineTasks[requestId] = nil
            schedulePermissionCleanup(requestId, after: 8)
        }
    }

    func copyPermissionSummary(_ pending: PendingAgentPermission, session: AgentSession?) {
        let summary = AgentPermissionAuditSummary.make(pending: pending, session: session)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(summary, forType: .string)
    }

    private func updateSessions(_ sessions: [AgentSession], for kind: AgentKind) {
        guard isRunning else { return }
        sessionsByKind[kind] = sessions
        let merged = AgentKind.allCases
            .flatMap { sessionsByKind[$0] ?? [] }
            .sorted { $0.lastActivity > $1.lastActivity }
        self.sessions = merged
        syncPill()
    }

    private func syncPill() {
        let active = pillSessions
        guard let representative = active.first(where: { $0.status == .needsAttention })
            ?? active.max(by: { $0.lastActivity < $1.lastActivity })
        else {
            if pillSignature != nil {
                activities.remove(channel: .agents); pillSignature = nil
            }
            return
        }

        let needsAttention = active.contains { $0.status == .needsAttention }
        let status: AgentStatus = needsAttention ? .needsAttention : representative.status
        let signature = "\(active.count)|\(status.rawValue)|\(representative.project)"
        guard signature != pillSignature else { return }
        pillSignature = signature
        activities.publish(Activity(
            kind: .agent(
                count: active.count,
                kind: representative.kind,
                project: representative.project,
                status: status
            ),
            priority: needsAttention ? .urgent : .normal,
            createdAt: Date()
        ))
    }
}

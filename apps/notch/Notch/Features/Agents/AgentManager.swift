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
        provider(for: kind)?.ingest(envelope, pid: pid)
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

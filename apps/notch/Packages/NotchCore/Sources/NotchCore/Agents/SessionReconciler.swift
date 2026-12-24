import Foundation

/// Merges the transcript scan and the hook state into the published sessions, and derives the events worth a
/// notification.
package enum SessionReconciler {
    package struct Inputs {
        package var scan: [ScannedSession] = []
        package var hookState: [String: HookSnapshot] = [:]
        package var hookCwd: [String: String] = [:]
        package var endedSessionIDs: Set<String> = []
        package var previous: [String: AgentSession] = [:]
        package var emittedAttentionAt: [String: Date] = [:]
        package var now: Date
        package var graceWindow: TimeInterval = 30

        package init(
            scan: [ScannedSession] = [],
            hookState: [String: HookSnapshot] = [:],
            hookCwd: [String: String] = [:],
            endedSessionIDs: Set<String> = [],
            previous: [String: AgentSession] = [:],
            emittedAttentionAt: [String: Date] = [:],
            now: Date,
            graceWindow: TimeInterval = 30
        ) {
            self.scan = scan
            self.hookState = hookState
            self.hookCwd = hookCwd
            self.endedSessionIDs = endedSessionIDs
            self.previous = previous
            self.emittedAttentionAt = emittedAttentionAt
            self.now = now
            self.graceWindow = graceWindow
        }
    }

    package struct Output {
        package let sessions: [String: AgentSession]
        package let events: [AgentEvent]
        /// The caller drops their hook and cwd bookkeeping.
        package let expiredHookIDs: [String]
        /// The updated dedup map; replaces the caller's `emittedAttentionAt`.
        package let emittedAttentionAt: [String: Date]
    }

    package static func reconcile(_ input: Inputs) -> Output {
        var sessions: [String: AgentSession] = [:]
        var expiredHookIDs: [String] = []
        var emittedAttentionAt = input.emittedAttentionAt

        for scanned in input.scan where !input.endedSessionIDs.contains(scanned.sessionId) {
            sessions[scanned.sessionId] = AgentSession(
                id: scanned.sessionId, kind: .claudeCode, project: agentProjectName(scanned.cwd),
                cwd: scanned.cwd, status: .idle, startedAt: scanned.lastActivity,
                lastActivity: scanned.lastActivity, pid: scanned.pid, gitBranch: scanned.gitBranch,
                terminalFocusURL: scanned.focusURL, lastPrompt: scanned.prompt,
                lastResponse: scanned.response, terminalName: scanned.terminalName,
                herdrPaneID: scanned.herdrPaneID, t3Thread: scanned.t3Thread,
                terminalBundleID: scanned.terminalBundleID,
                isDetached: scanned.isDetached
            )
        }

        // A real session shows up in the scan within a reconcile or two, so a hook without a live process past the
        // grace window is a crash that never sent SessionEnd.
        for sid in input.hookState.keys where sessions[sid] == nil {
            if input.endedSessionIDs.contains(sid) {
                continue
            }
            guard let hook = input.hookState[sid] else { continue }
            let withinGrace = input.now.timeIntervalSince(hook.time) <= input.graceWindow
            guard let cwd = input.hookCwd[sid] else {
                // Without a cwd it can never be shown, so expire it here.
                if !withinGrace {
                    expiredHookIDs.append(sid)
                    emittedAttentionAt[sid] = nil
                }
                continue
            }
            if withinGrace {
                sessions[sid] = AgentSession(
                    id: sid, kind: .claudeCode, project: agentProjectName(cwd), cwd: cwd,
                    status: .idle, startedAt: hook.time, lastActivity: hook.time,
                    pid: nil, gitBranch: nil, detail: hook.message
                )
            } else {
                expiredHookIDs.append(sid)
                emittedAttentionAt[sid] = nil
            }
        }

        for sid in sessions.keys {
            var session = sessions[sid]!
            let scanned = input.scan.first { $0.sessionId == sid }
            let resolved = StatusReducer.reduce(
                hook: input.hookState[sid], scan: scanned.map(scanInput), now: input.now
            )
            session.status = resolved.status
            session.activityVerb = resolved.status.isBusy ? resolved.verb : nil
            session.detail = input.hookState[sid]?.message ?? session.detail
            // Any newer hook means the request was answered or timed out, so Approve/Deny must disappear.
            if let hook = input.hookState[sid], hook.name == "PermissionRequest" {
                session.permissionRequestId = hook.requestId
            }
            if let prev = input.previous[sid] {
                session.startedAt = prev.startedAt
                // Keep previously-captured detail if this cycle didn't see it.
                session.detail = session.detail ?? prev.detail
                session.terminalFocusURL = session.terminalFocusURL ?? prev.terminalFocusURL
                session.terminalName = session.terminalName ?? prev.terminalName
                session.herdrPaneID = session.herdrPaneID ?? prev.herdrPaneID
                session.t3Thread = session.t3Thread ?? prev.t3Thread
                session.terminalBundleID = session.terminalBundleID ?? prev.terminalBundleID
                session.lastPrompt = session.lastPrompt ?? prev.lastPrompt
                session.lastResponse = session.lastResponse ?? prev.lastResponse
            }
            sessions[sid] = session
        }

        let events = deriveEvents(
            sessions: sessions, previous: input.previous,
            hookState: input.hookState, emittedAttentionAt: &emittedAttentionAt
        )

        return Output(
            sessions: sessions, events: events,
            expiredHookIDs: expiredHookIDs, emittedAttentionAt: emittedAttentionAt
        )
    }

    /// `PermissionTimedOut` is absent on purpose: it follows a prompt we already announced.
    private static let attentionHooks: Set<String> = ["Notification", "PermissionRequest", "StopFailure"]

    private static func deriveEvents(
        sessions: [String: AgentSession],
        previous: [String: AgentSession],
        hookState: [String: HookSnapshot],
        emittedAttentionAt: inout [String: Date]
    ) -> [AgentEvent] {
        var events: [AgentEvent] = []
        for (sid, session) in sessions {
            // Keyed on the hook's time, so two prompts in a row each fire once.
            if session.status == .needsAttention,
               let attentionTime = hookState[sid].flatMap({
                   attentionHooks.contains($0.name) ? $0.time : nil
               })
            {
                if emittedAttentionAt[sid] != attentionTime {
                    emittedAttentionAt[sid] = attentionTime
                    events.append(AgentEvent(kind: .needsAttention, session: session, message: session.detail))
                }
                continue
            }

            guard let prev = previous[sid] else {
                // Only a genuine SessionStart hook announces a start; sessions that
                // predate the app/enable are discovered silently by the scan.
                if hookState[sid]?.name == "SessionStart" {
                    events.append(AgentEvent(kind: .started, session: session, message: nil))
                }
                continue
            }

            if prev.status != session.status, session.status == .finished {
                events.append(AgentEvent(kind: .finished, session: session, message: nil))
            }
        }
        for (sid, session) in previous where sessions[sid] == nil {
            emittedAttentionAt[sid] = nil
            events.append(AgentEvent(kind: .ended, session: session, message: nil))
        }
        return events
    }

    private static func scanInput(_ scanned: ScannedSession) -> StatusReducer.Scan {
        StatusReducer.Scan(lastActivity: scanned.lastActivity, busy: scanned.busyStatus, verb: scanned.verb)
    }
}

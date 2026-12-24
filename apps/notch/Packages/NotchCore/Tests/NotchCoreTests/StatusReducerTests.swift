import Foundation
@testable import NotchCore
import Testing

struct StatusReducerTests {
    /// Both fixtures sit well inside `busyEvidenceTimeout`, so a test only meets
    /// the staleness backstop when it asks for it by passing its own `now`.
    private let now: Date
    private let t0: Date
    private let later: Date

    init() {
        let now = Date()
        self.now = now
        t0 = now.addingTimeInterval(-120)
        later = now.addingTimeInterval(-10)
    }

    private func hook(_ name: String, at time: Date) -> HookSnapshot {
        HookSnapshot(name: name, time: time, message: nil, tool: nil)
    }

    private func scan(at time: Date, busy: AgentStatus, verb: String? = nil) -> StatusReducer.Scan {
        StatusReducer.Scan(lastActivity: time, busy: busy, verb: verb)
    }

    struct FreshHook: Sendable {
        var name: String
        var message: String?
        var tool: String?
        var type: String?
        /// What the older transcript implies, when there is one.
        var transcript: StatusReducer.Resolved?
        var expected: StatusReducer.Resolved
    }

    @Test(arguments: [
        FreshHook(
            name: "UserPromptSubmit",
            transcript: .init(status: .idle, verb: nil),
            expected: .init(status: .running, verb: "Thinking")
        ),
        FreshHook(name: "PreToolUse", tool: "Write", expected: .init(status: .editing, verb: "Editing")),
        FreshHook(name: "PreToolUse", tool: "Bash", expected: .init(status: .tool, verb: "Running")),
        FreshHook(name: "PreToolUse", expected: .init(status: .running, verb: "Thinking")),
        FreshHook(name: "PostToolUse", expected: .init(status: .running, verb: "Thinking")),
        FreshHook(
            name: "PostToolUseFailure",
            transcript: .init(status: .editing, verb: "Editing"),
            expected: .init(status: .running, verb: "Thinking")
        ),
        FreshHook(
            name: "Notification", message: "Claude needs your permission to run rm -rf",
            expected: .init(status: .needsAttention, verb: nil)
        ),
        FreshHook(
            name: "Notification", message: "Claude needs your permission to use waiting-room-cli",
            expected: .init(status: .needsAttention, verb: nil)
        ),
        FreshHook(name: "Notification", expected: .init(status: .needsAttention, verb: nil)),
        FreshHook(
            name: "Notification", message: "Claude is waiting for your input",
            transcript: .init(status: .running, verb: "Thinking"),
            expected: .init(status: .idle, verb: nil)
        ),
        FreshHook(
            name: "Notification", message: "Claude is waiting for your input",
            expected: .init(status: .idle, verb: nil)
        ),
        FreshHook(
            name: "Notification", message: "Claude is waiting", type: "idle_prompt",
            transcript: .init(status: .running, verb: nil),
            expected: .init(status: .idle, verb: nil)
        ),
        FreshHook(
            name: "Notification", message: "waiting for your input", type: "permission_prompt",
            expected: .init(status: .needsAttention, verb: nil)
        ),
        FreshHook(
            name: "Notification", type: "quota_auto_resume_fired",
            transcript: .init(status: .tool, verb: "Running"),
            expected: .init(status: .tool, verb: "Running")
        ),
        FreshHook(
            name: "PermissionRequest", message: "Bash: rm -rf build",
            transcript: .init(status: .tool, verb: nil),
            expected: .init(status: .needsAttention, verb: nil)
        ),
        FreshHook(name: "PermissionResolved", expected: .init(status: .running, verb: "Thinking")),
        FreshHook(
            name: "PermissionTimedOut",
            transcript: .init(status: .tool, verb: nil),
            expected: .init(status: .needsAttention, verb: nil)
        ),
        FreshHook(name: "Stop", expected: .init(status: .finished, verb: nil)),
        FreshHook(name: "SessionEnd", expected: .init(status: .finished, verb: nil)),
        FreshHook(
            name: "StopFailure", message: "rate_limit",
            transcript: .init(status: .running, verb: "Thinking"),
            expected: .init(status: .needsAttention, verb: nil)
        ),
        FreshHook(
            name: "SessionStart",
            transcript: .init(status: .tool, verb: "Running"),
            expected: .init(status: .tool, verb: "Running")
        ),
        FreshHook(name: "SessionStart", expected: .init(status: .idle, verb: nil)),
        FreshHook(
            name: "WeirdFutureHook",
            transcript: .init(status: .editing, verb: "Editing"),
            expected: .init(status: .editing, verb: "Editing")
        ),
    ])
    func freshHook(_ fresh: FreshHook) {
        let resolved = StatusReducer.reduce(
            hook: HookSnapshot(
                name: fresh.name, time: later, message: fresh.message,
                tool: fresh.tool, notificationType: fresh.type
            ),
            scan: fresh.transcript.map { scan(at: t0, busy: $0.status, verb: $0.verb) }
        )
        #expect(resolved == fresh.expected)
    }

    @Test func staleHookYieldsToTranscript() {
        let resolved = StatusReducer.reduce(
            hook: hook("UserPromptSubmit", at: t0),
            scan: scan(at: later, busy: .editing, verb: "Editing")
        )
        #expect(resolved == .init(status: .editing, verb: "Editing"))
    }

    @Test func hookEqualToFileTimeStillWins() {
        // The boundary is inclusive (>=): a hook stamped at the file mtime wins.
        let resolved = StatusReducer.reduce(
            hook: hook("Stop", at: t0),
            scan: scan(at: t0, busy: .running)
        )
        #expect(resolved.status == .finished)
    }

    @Test func busyTranscriptGoesIdleOnceEvidenceIsStale() {
        let stale = now.addingTimeInterval(-StatusReducer.busyEvidenceTimeout - 1)
        let resolved = StatusReducer.reduce(
            hook: nil, scan: scan(at: stale, busy: .running, verb: "Thinking"), now: now
        )
        #expect(resolved == .init(status: .idle, verb: nil))
    }

    @Test func staleBusyHookIsAlsoDemoted() {
        let stale = now.addingTimeInterval(-StatusReducer.busyEvidenceTimeout - 1)
        let resolved = StatusReducer.reduce(hook: hook("UserPromptSubmit", at: stale), scan: nil, now: now)
        #expect(resolved.status == .idle)
    }

    @Test func staleNeedsAttentionIsNotDemoted() {
        // A permission prompt is answered when the user gets to it, however long
        // that takes; only claims of *work* expire.
        let stale = now.addingTimeInterval(-StatusReducer.busyEvidenceTimeout * 10)
        let resolved = StatusReducer.reduce(
            hook: hook("PermissionRequest", at: stale), scan: nil, now: now
        )
        #expect(resolved.status == .needsAttention)
    }

    @Test func noHookNoScanIsIdle() {
        #expect(StatusReducer.reduce(hook: nil, scan: nil) == .init(status: .idle, verb: nil))
    }

    @Test func noHookUsesTranscript() {
        let resolved = StatusReducer.reduce(hook: nil, scan: scan(at: t0, busy: .tool, verb: "Reading"))
        #expect(resolved == .init(status: .tool, verb: "Reading"))
    }
}

import Foundation

package struct HookSnapshot: Equatable, Sendable {
    package let name: String
    package let time: Date
    package let message: String?
    package let tool: String?
    package var requestId: String?
    /// Claude's own classification, such as `idle_prompt`.
    package var notificationType: String?

    package init(
        name: String,
        time: Date,
        message: String?,
        tool: String?,
        requestId: String? = nil,
        notificationType: String? = nil
    ) {
        self.name = name
        self.time = time
        self.message = message
        self.tool = tool
        self.requestId = requestId
        self.notificationType = notificationType
    }
}

package enum StatusReducer {
    package struct Scan: Equatable, Sendable {
        package let lastActivity: Date
        package let busy: AgentStatus
        package let verb: String?
    }

    package struct Resolved: Equatable, Sendable {
        package let status: AgentStatus
        package let verb: String?
    }

    /// Nothing else rescues a turn that ended without a terminal hook, such as a killed agent. Long enough that a
    /// full build is never demoted while it runs.
    package static let busyEvidenceTimeout: TimeInterval = 600

    package static func reduce(hook: HookSnapshot?, scan: Scan?, now: Date = Date()) -> Resolved {
        let resolved = decide(hook: hook, scan: scan)
        guard resolved.status.isBusy else { return resolved }
        let newestEvidence = max(hook?.time ?? .distantPast, scan?.lastActivity ?? .distantPast)
        guard now.timeIntervalSince(newestEvidence) > busyEvidenceTimeout else { return resolved }
        return Resolved(status: .idle, verb: nil)
    }

    /// A hook newer than the last transcript write marks an exact transition and wins. The transcript also covers
    /// sessions older than the hooks.
    private static func decide(hook: HookSnapshot?, scan: Scan?) -> Resolved {
        let fileTime = scan?.lastActivity ?? .distantPast

        if let hook, hook.time >= fileTime {
            switch hook.name {
            case "Notification":
                // Also covers idle nudges and pure information, so only some notifications mean needs-you.
                if let resolved = notificationStatus(hook) {
                    return resolved
                }
            case "StopFailure":
                // Died on an API error: no Stop hook ever fires, and the work didn't happen.
                return Resolved(status: .needsAttention, verb: nil)
            case "PermissionRequest":
                // The hook client is blocked on our reply.
                return Resolved(status: .needsAttention, verb: nil)
            case "PermissionTimedOut":
                // Claude fell back to its terminal prompt, so it still needs the user.
                return Resolved(status: .needsAttention, verb: nil)
            case "Stop", "SessionEnd": return Resolved(status: .finished, verb: nil)
            case "UserPromptSubmit", "PostToolUse", "PostToolUseFailure", "PermissionResolved":
                // A failed tool fires only PostToolUseFailure.
                return Resolved(status: .running, verb: "Thinking")
            case "PreToolUse":
                if let tool = hook.tool {
                    return Resolved(status: agentEditTools.contains(tool) ? .editing : .tool, verb: agentToolVerb(tool))
                }
                return Resolved(status: .running, verb: "Thinking")
            // A session that just started has done nothing yet: without a transcript
            // to say otherwise it is waiting for its first prompt, not working.
            case "SessionStart": return Resolved(status: scan?.busy ?? .idle, verb: scan?.verb)
            default: break
            }
        }

        guard let scan else { return Resolved(status: .idle, verb: nil) }
        return Resolved(status: scan.busy, verb: scan.verb)
    }

    /// nil when it says nothing about the session, such as an auth confirmation. The message text is only read on
    /// versions that send no type.
    private static func notificationStatus(_ hook: HookSnapshot) -> Resolved? {
        guard let type = hook.notificationType else {
            return isIdleNotification(hook.message)
                ? Resolved(status: .idle, verb: nil)
                : Resolved(status: .needsAttention, verb: nil)
        }
        switch type {
        case "idle_prompt": return Resolved(status: .idle, verb: nil)
        case "permission_prompt", "agent_needs_input",
             "elicitation_dialog", "elicitation_url_dialog":
            return Resolved(status: .needsAttention, verb: nil)
        case "agent_completed": return Resolved(status: .finished, verb: nil)
        default: return nil
        }
    }

    /// Anchored to the actual phrase: a permission prompt may contain "waiting" or "idle" in its tool name.
    private static func isIdleNotification(_ message: String?) -> Bool {
        guard let message = message?.lowercased() else { return false }
        return message.contains("waiting for your input")
            || message.contains("waiting for input")
    }
}

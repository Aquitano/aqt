import Foundation

package enum AgentKind: String, Codable, CaseIterable, Identifiable, Sendable {
    case claudeCode
    case codex
    case openCode
    case ohMyPi
    case t3code

    package var id: String {
        rawValue
    }

    package var shortName: String {
        switch self {
        case .claudeCode: "claude"
        case .codex: "codex"
        case .openCode: "opencode"
        case .ohMyPi: "omp"
        case .t3code: "t3"
        }
    }

    package var displayName: String {
        switch self {
        case .claudeCode: "Claude Code"
        case .codex: "Codex"
        case .openCode: "OpenCode"
        case .ohMyPi: "oh-my-pi"
        case .t3code: "T3 Code"
        }
    }

    package var symbol: String {
        switch self {
        case .claudeCode: "sparkles"
        case .codex: "chevron.left.forwardslash.chevron.right"
        case .openCode: "curlybraces"
        case .ohMyPi: "fossil.shell.fill"
        case .t3code: "square.grid.2x2"
        }
    }
}

/// The permission round trip is implemented but switched off: requests are answered "ask", so the agent shows its
/// own terminal prompt.
package enum AgentFeatures {
    package static let permissionApproval = false
}

package enum AgentStatus: String, Codable, Sendable {
    case running // generating / thinking
    case editing // applying a file edit (Edit/Write/MultiEdit)
    case tool // running a non-edit tool (Bash, etc.)
    case idle // alive, waiting for the next prompt
    case needsAttention // permission prompt / waiting on the user
    case finished // turn just completed (transient, then idle)

    package var isBusy: Bool {
        switch self {
        case .running, .editing, .tool: true
        case .idle, .needsAttention, .finished: false
        }
    }

    package var label: String {
        switch self {
        case .running: "running"
        case .editing: "editing"
        case .tool: "tool"
        case .idle: "idle"
        case .needsAttention: "needs you"
        case .finished: "done"
        }
    }
}

/// Its sessions have no terminal tab a jump could select, so they open the app through `deepLink`.
package struct T3ThreadRef: Codable, Equatable, Sendable {
    package let environmentID: String
    package let threadID: String

    /// Injected by T3 Code's embedded terminal into every process it hosts.
    package static let environmentIDKey = "T3CODE_ENVIRONMENT_ID"
    package static let threadIDKey = "T3CODE_THREAD_ID"

    package init(environmentID: String, threadID: String) {
        self.environmentID = environmentID
        self.threadID = threadID
    }

    package init?(processEnvironment env: [String: String]) {
        guard let environmentID = env[Self.environmentIDKey], !environmentID.isEmpty,
              let threadID = env[Self.threadIDKey], !threadID.isEmpty else { return nil }
        self.init(environmentID: environmentID, threadID: threadID)
    }

    /// T3 Code 0.0.36 registers the scheme but does not navigate on this URL yet. The path matches its own
    /// `buildAgentAwarenessDeepLink`.
    package var deepLink: URL? {
        guard let environment = environmentID.addingPercentEncoding(withAllowedCharacters: Self.pathSegment),
              let thread = threadID.addingPercentEncoding(withAllowedCharacters: Self.pathSegment)
        else {
            return nil
        }
        return URL(string: "t3code://threads/\(environment)/\(thread)")
    }

    private static let pathSegment = CharacterSet.alphanumerics
        .union(CharacterSet(charactersIn: "-._~"))
}

package struct AgentSession: Identifiable, Equatable, Sendable {
    package let id: String
    package let kind: AgentKind
    package var project: String
    package var cwd: String?
    package var status: AgentStatus
    package var startedAt: Date
    package var lastActivity: Date
    package var pid: pid_t?
    package var gitBranch: String?
    package var detail: String?
    /// Focuses the exact terminal tab, such as Warp's `warp://session/<uuid>`.
    package var terminalFocusURL: String?
    package var lastPrompt: String?
    package var lastResponse: String?
    package var terminalName: String?
    /// Jumping needs it because the pane's owner is a detached daemon, not the window on screen.
    package var herdrPaneID: String?
    package var t3Thread: T3ThreadRef?
    /// Lets a notification stay quiet while that window is in front.
    package var terminalBundleID: String?
    /// Still running, but on a pty nothing draws any more.
    package var isDetached: Bool = false
    package var activityVerb: String?
    package var parentSessionID: String?
    package var permissionRequestId: String?

    package init(
        id: String,
        kind: AgentKind,
        project: String,
        cwd: String? = nil,
        status: AgentStatus,
        startedAt: Date,
        lastActivity: Date,
        pid: pid_t? = nil,
        gitBranch: String? = nil,
        detail: String? = nil,
        terminalFocusURL: String? = nil,
        lastPrompt: String? = nil,
        lastResponse: String? = nil,
        terminalName: String? = nil,
        herdrPaneID: String? = nil,
        t3Thread: T3ThreadRef? = nil,
        terminalBundleID: String? = nil,
        isDetached: Bool = false,
        activityVerb: String? = nil,
        parentSessionID: String? = nil,
        permissionRequestId: String? = nil
    ) {
        self.id = id
        self.kind = kind
        self.project = project
        self.cwd = cwd
        self.status = status
        self.startedAt = startedAt
        self.lastActivity = lastActivity
        self.pid = pid
        self.gitBranch = gitBranch
        self.detail = detail
        self.terminalFocusURL = terminalFocusURL
        self.lastPrompt = lastPrompt
        self.lastResponse = lastResponse
        self.terminalName = terminalName
        self.herdrPaneID = herdrPaneID
        self.t3Thread = t3Thread
        self.terminalBundleID = terminalBundleID
        self.isDetached = isDetached
        self.activityVerb = activityVerb
        self.parentSessionID = parentSessionID
        self.permissionRequestId = permissionRequestId
    }
}

/// Claude's tool names, case sensitive. Shared by the transcript parser and the status reducer.
package let agentEditTools: Set<String> = ["Edit", "Write", "MultiEdit", "NotebookEdit"]

package func agentToolVerb(_ tool: String) -> String {
    switch tool.lowercased() {
    case "bash", "shell": "Running"
    case "read", "notebookread", "cat", "view": "Reading"
    case "edit", "write", "multiedit", "notebookedit", "apply_patch", "str_replace_editor", "update":
        "Editing"
    case "grep", "glob", "search", "codebase_search", "ripgrep", "ls": "Searching"
    case "webfetch", "websearch", "fetch", "browser": "Browsing"
    case "task", "agent": "Delegating"
    case "todowrite", "todoread": "Planning"
    default:
        tool.isEmpty ? "Working" : tool.prefix(1).uppercased() + tool.dropFirst()
    }
}

package func agentClip(_ string: String, max: Int = 240) -> String {
    let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.count <= max ? trimmed : String(trimmed.prefix(max)) + "…"
}

package func agentProjectName(_ cwd: String?) -> String {
    guard let cwd, !cwd.isEmpty else { return "—" }
    return (cwd as NSString).lastPathComponent
}

package struct AgentEvent: Sendable {
    package enum Kind: Sendable {
        case started
        case needsAttention
        case finished
        case ended
    }

    package let kind: Kind
    package let session: AgentSession
    package let message: String?

    package init(kind: Kind, session: AgentSession, message: String? = nil) {
        self.kind = kind
        self.session = session
        self.message = message
    }
}

/// Line-delimited JSON over `~/.notch/agents.sock`. Clients normalize the fields, so the server stays
/// agent-agnostic.
package struct HookEnvelope: Codable, Sendable {
    package var agent: String // AgentKind.rawValue
    package var hook: String // event name ("Notification", "Stop", "agent-turn-complete", ...)
    package var sessionId: String?
    package var cwd: String?
    package var transcriptPath: String?
    package var message: String?
    /// Best-effort agent process id (client's getppid()), used as a liveness hint.
    package var pid: Int32?

    /// "started" | "busy" | "tool" | "editing" | "idle" | "finished" | "waiting" | "ended"
    package var status: String?
    package var tool: String?
    /// Claude's own classification, such as `idle_prompt` or `permission_prompt`.
    package var notificationType: String?
    package var prompt: String?
    package var response: String?
    package var model: String?
    package var project: String?
    package var parent: String?
    /// Correlates a blocking PermissionRequest hook with the app's decision reply.
    package var requestId: String?
    /// Optional so older hooks and app versions stay wire-compatible.
    package var permission: AgentPermissionRequest? = nil

    // Set when status == "usage".
    package var fiveHourUsed: Double?
    package var sevenDayUsed: Double?
    package var fiveHourResetsAt: Double?
    package var sevenDayResetsAt: Double?

    package init(
        agent: String,
        hook: String,
        sessionId: String? = nil,
        cwd: String? = nil,
        transcriptPath: String? = nil,
        message: String? = nil,
        pid: Int32? = nil,
        status: String? = nil,
        tool: String? = nil,
        notificationType: String? = nil,
        prompt: String? = nil,
        response: String? = nil,
        model: String? = nil,
        project: String? = nil,
        parent: String? = nil,
        requestId: String? = nil,
        permission: AgentPermissionRequest? = nil,
        fiveHourUsed: Double? = nil,
        sevenDayUsed: Double? = nil,
        fiveHourResetsAt: Double? = nil,
        sevenDayResetsAt: Double? = nil
    ) {
        self.agent = agent
        self.hook = hook
        self.sessionId = sessionId
        self.cwd = cwd
        self.transcriptPath = transcriptPath
        self.message = message
        self.pid = pid
        self.status = status
        self.tool = tool
        self.notificationType = notificationType
        self.prompt = prompt
        self.response = response
        self.model = model
        self.project = project
        self.parent = parent
        self.requestId = requestId
        self.permission = permission
        self.fiveHourUsed = fiveHourUsed
        self.sevenDayUsed = sevenDayUsed
        self.fiveHourResetsAt = fiveHourResetsAt
        self.sevenDayResetsAt = sevenDayResetsAt
    }
}

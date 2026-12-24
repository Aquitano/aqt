import Darwin
import Foundation

/// Every failure path exits 0, so the host agent is never blocked or made to fail by us. Never loads AppKit.
package enum HookClient {
    package static func runClaude() -> Never {
        let input = readStdin()
        let json = (try? JSONSerialization.jsonObject(with: input)) as? [String: Any] ?? [:]
        let event = (json["hook_event_name"] as? String) ?? "unknown"

        send(HookEnvelope(
            agent: AgentKind.claudeCode.rawValue,
            hook: event,
            sessionId: json["session_id"] as? String,
            cwd: json["cwd"] as? String,
            transcriptPath: json["transcript_path"] as? String,
            message: event == "PermissionRequest" ? permissionSummary(json) : claudeMessage(json),
            pid: agentPID(),
            tool: json["tool_name"] as? String,
            notificationType: json["notification_type"] as? String
        ))
        exit(0)
    }

    /// `StopFailure` carries no `message`, so name the error.
    private static func claudeMessage(_ json: [String: Any]) -> String? {
        if let message = json["message"] as? String {
            return message
        }
        let error = [json["error_type"] as? String, json["error_message"] as? String]
            .compactMap { $0 }
            .joined(separator: " — ")
        return error.isEmpty ? nil : agentClip(error)
    }

    private static func permissionSummary(_ json: [String: Any]) -> String? {
        let tool = json["tool_name"] as? String
        let input = json["tool_input"] as? [String: Any]
        let detail = (input?["command"] as? String)
            ?? (input?["file_path"] as? String)
            ?? (input?["url"] as? String)
            ?? (input?["description"] as? String)
        switch (tool, detail) {
        case let (tool?, detail?): return "\(tool): \(agentClip(detail))"
        case let (tool?, nil): return tool
        case let (nil, detail?): return agentClip(detail)
        default: return nil
        }
    }

    package static func dispatch(_ arguments: [String]) -> Never {
        if let index = arguments.firstIndex(of: "--source"), index + 1 < arguments.count {
            switch arguments[index + 1] {
            case "codex": runCodexHook()
            case "statusline": runStatusLine()
            default: runClaude()
            }
        }
        runClaude()
    }

    package static func runStatusLine() -> Never {
        let input = readStdin()
        let json = (try? JSONSerialization.jsonObject(with: input)) as? [String: Any] ?? [:]
        // No rate_limits in this refresh → nothing to report (don't overwrite with 0%).
        guard let limits = json["rate_limits"] as? [String: Any] else { exit(0) }
        let fiveHour = limits["five_hour"] as? [String: Any]
        let sevenDay = limits["seven_day"] as? [String: Any]

        send(HookEnvelope(
            agent: "usage", hook: "statusline", sessionId: json["session_id"] as? String,
            pid: agentPID(), status: "usage",
            fiveHourUsed: fiveHour?["used_percentage"] as? Double,
            sevenDayUsed: sevenDay?["used_percentage"] as? Double,
            fiveHourResetsAt: (fiveHour?["resets_at"] as? NSNumber)?.doubleValue,
            sevenDayResetsAt: (sevenDay?["resets_at"] as? NSNumber)?.doubleValue
        ))
        exit(0)
    }

    package static func runCodexHook() -> Never {
        let input = readStdin()
        let json = (try? JSONSerialization.jsonObject(with: input)) as? [String: Any] ?? [:]
        let event = (json["hook_event_name"] as? String) ?? "unknown"
        let toolName = json["tool_name"] as? String
        let toolInput = json["tool_input"] as? [String: Any]

        var status = "busy"
        var message: String?
        var prompt: String?
        var response: String?
        switch event {
        case "SessionStart": status = "started"
        case "UserPromptSubmit": status = "busy"; prompt = json["prompt"] as? String
        case "PostToolUse": status = "tool"
        case "PermissionRequest": status = "waiting"; message = (toolInput?["description"] as? String) ?? toolName
        case "Stop": status = "finished"; response = json["last_assistant_message"] as? String
        default: break
        }

        send(HookEnvelope(
            agent: AgentKind.codex.rawValue,
            hook: event,
            sessionId: json["session_id"] as? String,
            cwd: json["cwd"] as? String,
            transcriptPath: json["transcript_path"] as? String,
            message: message,
            pid: agentPID(),
            status: status,
            tool: toolName,
            prompt: prompt,
            response: response,
            model: json["model"] as? String
        ))
        exit(0)
    }

    /// Claude runs hooks through a `/bin/sh -c` wrapper, so `getppid()` is a shell that has already exited when the
    /// app reads the envelope.
    private static func agentPID() -> pid_t {
        let lookup = ProcessLookup()
        return lookup.firstAncestor(of: getppid(), maxDepth: 6) { pid in
            lookup.path(of: pid).map { isAgent($0, pid: pid, lookup: lookup) } ?? false
        } ?? getppid()
    }

    /// The `claude` CLI's executable is the versioned binary
    /// (`…/claude/versions/X.Y.Z`), so its process name is a version string
    /// rather than "claude" — match on the path, and fall back to argv for a
    /// runtime-hosted CLI (`node …/claude-code/cli.js`).
    private static func isAgent(_ path: String, pid: pid_t, lookup: ProcessLookup) -> Bool {
        let lower = path.lowercased()
        if lower.contains("/claude/") || lower.contains("/claude-code") {
            return true
        }
        let base = (path as NSString).lastPathComponent
        if base == "claude" || base == "codex" {
            return true
        }
        if base == "node" || base == "bun" || base == "deno" {
            return lookup.arguments(of: pid).contains { $0.lowercased().contains("claude") }
        }
        return false
    }

    private static func readStdin() -> Data {
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while true {
            let n = read(0, &buffer, buffer.count)
            guard n > 0 else { break }
            data.append(contentsOf: buffer[0 ..< n])
            if data.count > 1 << 20 {
                break
            }
        }
        return data
    }

    private static func send(_ envelope: HookEnvelope) {
        guard var line = try? JSONEncoder().encode(envelope) else { return }
        line.append(0x0A)
        guard line.count <= AgentSocket.maximumEnvelopeBytes else { return }

        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return }
        defer { close(fd) }

        // write() would otherwise raise SIGPIPE and fail the host agent's hook when the app closes mid-write.
        var noSigPipe: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))

        // Bound connect(): once the app's listen backlog fills, a blocking connect
        // has no timeout and would stall the host agent's turn (the hook entry may
        // carry no timeout of its own). Connect non-blocking, then poll briefly.
        let flags = fcntl(fd, F_GETFL, 0)
        _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)

        guard let rc = AgentSocket.withAddress(AgentSocket.url.path, { Darwin.connect(fd, $0, $1) })
        else { return }
        if rc != 0 {
            guard errno == EINPROGRESS else { return } // app not running: skip silently
            var pfd = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
            guard poll(&pfd, 1, 2000) == 1, pfd.revents & Int16(POLLOUT) != 0 else { return }
            var soError: Int32 = 0
            var soLen = socklen_t(MemoryLayout<Int32>.size)
            guard getsockopt(fd, SOL_SOCKET, SO_ERROR, &soError, &soLen) == 0,
                  soError == 0 else { return }
        }

        // Restore blocking with a send timeout so a stalled write can't hang either.
        _ = fcntl(fd, F_SETFL, flags)
        var sendTimeout = timeval(tv_sec: 2, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &sendTimeout, socklen_t(MemoryLayout<timeval>.size))

        _ = line.withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
    }
}

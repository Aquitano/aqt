import Foundation

package struct TranscriptState: Equatable, Sendable {
    package var branch: String?
    package var busy: AgentStatus
    package var verb: String?
    package var prompt: String?
    package var response: String?
    /// The newest entry, not the file's mtime: backup and sync tools touch transcripts.
    package var lastEntryAt: Date?
}

package enum TranscriptParser {
    /// Defaults to `.idle`: a tail that says nothing about the turn is not evidence of work.
    package static func parse(_ data: Data) -> TranscriptState {
        var branch: String?
        var status: AgentStatus = .idle
        var verb: String?
        var foundStatus = false
        var prompt: String?
        var response: String?
        var lastEntryAt: Date?

        for line in data.split(separator: 0x0A).reversed() {
            guard let obj = try? JSONSerialization.jsonObject(with: Data(line)) as? [String: Any] else { continue }
            if branch == nil {
                branch = obj["gitBranch"] as? String
            }
            // Reverse pass, so the first timestamp we meet is the newest.
            if lastEntryAt == nil, let stamp = obj["timestamp"] as? String {
                lastEntryAt = timestamp(stamp)
            }

            switch obj["type"] as? String {
            case "assistant":
                guard let message = obj["message"] as? [String: Any],
                      let content = message["content"] as? [[String: Any]] else { break }
                if !foundStatus {
                    if let tool = content.last(where: { ($0["type"] as? String) == "tool_use" }),
                       let name = tool["name"] as? String
                    {
                        // A pending tool_use is the last thing emitted: the turn is in
                        // progress (running it / awaiting its result).
                        status = agentEditTools.contains(name) ? .editing : .tool
                        verb = agentToolVerb(name)
                    } else if (message["stop_reason"] as? String) == "tool_use" {
                        // A thinking/text preamble whose turn continues with a tool in
                        // the following message (the tool_use block isn't in this one
                        // yet) — still in progress, not done.
                        status = .running
                        verb = "Thinking"
                    } else {
                        // end_turn or max_tokens: nothing left to run.
                        status = .idle
                        verb = nil
                    }
                    foundStatus = true
                }
                if response == nil {
                    let text = content
                        .compactMap { ($0["type"] as? String) == "text" ? $0["text"] as? String : nil }
                        .joined(separator: " ")
                    if !text.isEmpty {
                        response = agentClip(text)
                    }
                }
            case "user":
                guard let message = obj["message"] as? [String: Any] else { break }
                // A slash command echoes itself as user entries but starts no turn.
                if isLocalCommand(message) {
                    break
                }
                if !foundStatus {
                    // Esc fires no Stop hook, so the marker is the only end of the turn.
                    if isInterrupt(message) {
                        status = .idle
                        verb = nil
                    } else {
                        status = .running
                        verb = "Thinking"
                    }
                    foundStatus = true
                }
                if prompt == nil, let text = userPrompt(message) {
                    prompt = agentClip(text)
                }
            default:
                break
            }
            if branch != nil, foundStatus, prompt != nil, response != nil, lastEntryAt != nil {
                break
            }
        }
        return TranscriptState(
            branch: branch, busy: status, verb: verb,
            prompt: prompt, response: response, lastEntryAt: lastEntryAt
        )
    }

    private static func isInterrupt(_ message: [String: Any]) -> Bool {
        userText(message)?.hasPrefix("[Request interrupted by user") == true
    }

    /// Claude's own echo of a slash command (and the caveat block it writes
    /// alongside), which the CLI logs as a user entry.
    private static let localCommandPrefixes = [
        "<command-name>", "<local-command-caveat>", "<local-command-stdout>",
    ]

    private static func isLocalCommand(_ message: [String: Any]) -> Bool {
        guard let text = userText(message)?.trimmingCharacters(in: .whitespacesAndNewlines) else {
            return false
        }
        return localCommandPrefixes.contains { text.hasPrefix($0) }
    }

    private static func userPrompt(_ message: [String: Any]) -> String? {
        guard !isInterrupt(message), !isLocalCommand(message) else { return nil }
        return userText(message)
    }

    /// Nil for a `tool_result`, which is tool output and not the user's text.
    private static func userText(_ message: [String: Any]) -> String? {
        if let string = message["content"] as? String {
            return string.isEmpty ? nil : string
        }
        guard let content = message["content"] as? [[String: Any]] else { return nil }
        if content.contains(where: { ($0["type"] as? String) == "tool_result" }) {
            return nil
        }
        let text = content
            .compactMap { ($0["type"] as? String) == "text" ? $0["text"] as? String : nil }
            .joined(separator: " ")
        return text.isEmpty ? nil : text
    }

    /// Entry timestamps are ISO-8601 with fractional seconds; tolerate the plain
    /// form too rather than losing the activity time to a format change.
    private static let fractionalISO8601 = Date.ISO8601FormatStyle(includingFractionalSeconds: true)

    private static func timestamp(_ string: String) -> Date? {
        (try? Date(string, strategy: fractionalISO8601)) ?? (try? Date(string, strategy: .iso8601))
    }
}

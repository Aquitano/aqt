import NotchCore
import SwiftUI

/// The pill's reserved width and its rendered label both read this, so a producer cannot shift the notch geometry.
enum ActivityPresenter {
    static func symbol(for kind: Activity.Kind) -> String {
        switch kind {
        case .nowPlaying: "music.note"
        case .charging: "bolt.fill"
        case .lowBattery: "battery.25"
        case .lowPowerMode: "battery.0"
        case let .deviceConnected(_, symbol, _): symbol
        case let .audioRoute(_, symbol): symbol
        case let .focus(isOn): isOn ? "moon.fill" : "moon"
        case let .peek(_, _, symbol, _): symbol
        case .timer: "timer"
        case let .agent(_, kind, _, _): kind.symbol
        case .screenshotCandidates: "photo"
        }
    }

    /// The pill reserves its width from this string, so the view and the layout must read the same value.
    static func compactLabel(for kind: Activity.Kind) -> String {
        switch kind {
        case .nowPlaying: ""
        case let .charging(percent, _, _): "\(percent)%"
        case let .lowBattery(percent): "\(percent)%"
        case .lowPowerMode: "Low Power"
        case let .deviceConnected(name, _, battery): battery.map { "\($0)%" } ?? name
        case let .audioRoute(name, _): name
        case .focus: "Focus"
        case let .peek(title, _, _, _): title
        // The pill draws the live countdown (see CompactView), not the name, so
        // reserve width for the clock — that string is what actually gets rendered.
        case let .timer(_, endsAt, pausedRemaining):
            (pausedRemaining ?? max(0, endsAt.timeIntervalSinceNow)).clockString
        case let .agent(count, _, _, status): count > 1 ? "\(count) agents" : status.label
        case let .screenshotCandidates(candidates):
            ScreenshotCandidatePolicy.coalescedLabel(count: candidates.count)
        }
    }

    /// Must match the widest-label list measured in `NotchLayout.compactAgentSlotWidth`.
    static func agentCompactStatus(_ status: AgentStatus) -> String {
        switch status {
        case .running: "Running"
        case .editing: "Editing"
        case .tool: "Working"
        case .idle: "Idle"
        case .needsAttention: "Needs you"
        case .finished: "Done"
        }
    }

    static let agentWorkingTint = Color(red: 0.40, green: 0.92, blue: 0.55)

    static func agentTint(_ status: AgentStatus) -> Color {
        switch status {
        case .needsAttention: .orange
        case .finished: .green
        case .running, .tool: .cyan
        case .editing: .blue
        case .idle: .white.opacity(0.6)
        }
    }
}

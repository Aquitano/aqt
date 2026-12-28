import Foundation

/// The two pomodoro phases the timer tab cycles between. `rest` renders as
/// "Break"; the raw value stays stable for persistence.
package enum PomodoroPhase: String, CaseIterable, Identifiable {
    case focus
    case rest

    package var id: String {
        rawValue
    }

    package var title: String {
        switch self {
        case .focus: "Focus"
        case .rest: "Break"
        }
    }
}

package enum PomodoroPolicy {
    package static let minuteRange: ClosedRange<Int> = 5 ... 90

    package static func defaultMinutes(for phase: PomodoroPhase) -> Int {
        switch phase {
        case .focus: 25
        case .rest: 5
        }
    }

    package static func clampedMinutes(_ minutes: Int) -> Int {
        min(max(minutes, minuteRange.lowerBound), minuteRange.upperBound)
    }

    package static func next(after phase: PomodoroPhase) -> PomodoroPhase {
        switch phase {
        case .focus: .rest
        case .rest: .focus
        }
    }

    package struct CompletionPeek: Equatable {
        package var title: String
        package var message: String
    }

    /// nil phase = a plain countdown started outside the pomodoro tab.
    package static func completionPeek(for phase: PomodoroPhase?, name: String) -> CompletionPeek {
        switch phase {
        case .focus: CompletionPeek(title: "Focus finished", message: "Time for a break")
        case .rest: CompletionPeek(title: "Break over", message: "Back to focus")
        case nil: CompletionPeek(title: name, message: "Timer finished")
        }
    }
}

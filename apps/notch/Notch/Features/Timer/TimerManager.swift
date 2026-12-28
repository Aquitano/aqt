import AppKit
import NotchCore

/// The activity has no TTL; it stays until the timer fires or is cancelled.
@MainActor
@Observable
final class TimerManager {
    enum RunState: Equatable { case idle, running, paused }

    private(set) var runState: RunState = .idle
    /// nil for a plain countdown.
    private(set) var activePhase: PomodoroPhase?
    private(set) var endsAt: Date?
    private(set) var pausedRemaining: TimeInterval?
    private(set) var totalDuration: TimeInterval = 0
    private(set) var completedFocusSessions = 0
    var selectedPhase: PomodoroPhase = .focus

    var isRunning: Bool {
        runState != .idle
    }

    private unowned let activities: ActivityManager
    private let clock: any Clock<Duration>
    private var activityID: UUID?
    private var name = ""
    private var task: Task<Void, Never>?

    init(activities: ActivityManager, clock: any Clock<Duration> = ContinuousClock()) {
        self.activities = activities
        self.clock = clock
    }

    func start(phase: PomodoroPhase, minutes: Int) {
        begin(
            name: phase.title,
            duration: TimeInterval(PomodoroPolicy.clampedMinutes(minutes) * 60),
            phase: phase
        )
    }

    func start(name: String, duration: TimeInterval) {
        begin(name: name, duration: duration, phase: nil)
    }

    func pause() {
        guard runState == .running, let endsAt else { return }
        task?.cancel()
        task = nil
        let remaining = max(0, endsAt.timeIntervalSinceNow)
        pausedRemaining = remaining
        self.endsAt = nil
        runState = .paused
        republish(endsAt: Date().addingTimeInterval(remaining), pausedRemaining: remaining)
    }

    func resume() {
        guard runState == .paused, let remaining = pausedRemaining else { return }
        let endsAt = Date().addingTimeInterval(remaining)
        self.endsAt = endsAt
        pausedRemaining = nil
        runState = .running
        republish(endsAt: endsAt, pausedRemaining: nil)
        schedule(seconds: remaining)
    }

    func cancel() {
        task?.cancel()
        task = nil
        clearActivity()
        reset()
    }

    private func begin(name: String, duration: TimeInterval, phase: PomodoroPhase?) {
        cancel()
        self.name = name
        activePhase = phase
        totalDuration = duration
        let endsAt = Date().addingTimeInterval(duration)
        self.endsAt = endsAt
        runState = .running
        republish(endsAt: endsAt, pausedRemaining: nil)
        schedule(seconds: duration)
    }

    private func schedule(seconds: TimeInterval) {
        task = Task { [weak self, clock] in
            try? await clock.sleep(for: .seconds(seconds))
            guard !Task.isCancelled else { return }
            self?.complete()
        }
    }

    private func complete() {
        let peek = PomodoroPolicy.completionPeek(for: activePhase, name: name)
        if activePhase == .focus {
            completedFocusSessions += 1
        }
        if let phase = activePhase {
            selectedPhase = PomodoroPolicy.next(after: phase)
        }
        task = nil
        clearActivity()
        reset()
        activities.peek(title: peek.title, message: peek.message, symbol: "timer", tint: .warning, ttl: 6)
        NSSound.beep()
    }

    private func reset() {
        runState = .idle
        activePhase = nil
        endsAt = nil
        pausedRemaining = nil
        totalDuration = 0
    }

    /// A paused timer swaps the target for a frozen remaining time.
    private func republish(endsAt: Date, pausedRemaining: TimeInterval?) {
        clearActivity()
        let activity = Activity(
            kind: .timer(name: name, endsAt: endsAt, pausedRemaining: pausedRemaining),
            priority: .normal, createdAt: Date()
        )
        activityID = activity.id
        activities.publish(activity)
    }

    private func clearActivity() {
        if let id = activityID {
            activities.remove(id: id)
        }
        activityID = nil
    }
}

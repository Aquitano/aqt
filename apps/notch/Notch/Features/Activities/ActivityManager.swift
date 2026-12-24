import NotchCore
import SwiftUI

/// The top entry renders in the compact pill; the rest cycle.
@MainActor
@Observable
final class ActivityManager {
    private(set) var activities: [Activity] = []
    /// Bumps on every new activity so views can fire a one-shot "pop".
    private(set) var lastEventID = UUID()

    private var cycleOffset = 0
    @ObservationIgnored private unowned let notch: NotchCoordinator
    @ObservationIgnored private let clock: any Clock<Duration>
    @ObservationIgnored private var ttlTasks: [UUID: Task<Void, Never>] = [:]

    init(notch: NotchCoordinator, clock: any Clock<Duration> = ContinuousClock()) {
        self.notch = notch
        self.clock = clock
    }

    var ordered: [Activity] {
        activities.sorted {
            $0.priority != $1.priority ? $0.priority > $1.priority : $0.createdAt > $1.createdAt
        }
    }

    private var pillCandidates: [Activity] {
        ordered.filter(\.showsInPill)
    }

    var compactActivity: Activity? {
        let list = pillCandidates
        guard !list.isEmpty else { return nil }
        return list[cycleOffset % list.count]
    }

    var compactActivityCount: Int {
        pillCandidates.count
    }

    func contains(channel: Activity.Channel) -> Bool {
        activities.contains { $0.channel == channel }
    }

    func publish(_ activity: Activity) {
        // Resetting the cycle and firing the attention pop only on a genuinely new
        // entry keeps an in-place channel update (e.g. an agent's running -> editing,
        // or a charging-percent tick) from yanking the pill back to the top or
        // replaying the pop on every status flip.
        let replaced = replaceOrInsert(activity)
        if !replaced {
            cycleOffset = 0
            lastEventID = activity.id
        }
        scheduleTTL(activity)
        notch.showCompact()
    }

    /// Peeks have no channel, so they stack, and they always expire.
    func peek(
        title: String,
        message: String = "",
        symbol: String,
        tint: Activity.PeekTint = .neutral,
        ttl: TimeInterval = 4
    ) {
        publish(Activity(
            kind: .peek(title: title, message: message, symbol: symbol, tint: tint),
            priority: .urgent,
            createdAt: Date(),
            ttl: ttl
        ))
    }

    func remove(id: UUID) {
        ttlTasks[id]?.cancel()
        ttlTasks[id] = nil
        activities.removeAll { $0.id == id }
        if cycleOffset >= max(activities.count, 1) {
            cycleOffset = 0
        }
    }

    func remove(channel: Activity.Channel) {
        activities.filter { $0.channel == channel }.forEach { remove(id: $0.id) }
    }

    func cycle(forward: Bool = true) {
        let count = pillCandidates.count
        guard count > 1 else { return }
        cycleOffset = ((cycleOffset + (forward ? 1 : -1)) % count + count) % count
    }

    /// The tab is set before the expand: a body first evaluated inside the expand transaction does not pick up a tab
    /// written later in the same turn.
    func requestExpand(tab: NotchState.ExpandedTab) {
        notch.select(tab: tab)
        notch.expand()
    }

    /// True when it replaced the entry on the same channel.
    @discardableResult
    private func replaceOrInsert(_ activity: Activity) -> Bool {
        var replaced = false
        if let channel = activity.channel {
            let before = activities.count
            activities.removeAll { $0.channel == channel }
            replaced = activities.count != before
        }
        activities.append(activity)
        return replaced
    }

    private func scheduleTTL(_ activity: Activity) {
        guard let ttl = activity.ttl else { return }
        ttlTasks[activity.id]?.cancel()
        ttlTasks[activity.id] = Task { [weak self, clock] in
            try? await clock.sleep(for: .seconds(ttl))
            guard !Task.isCancelled else { return }
            self?.remove(id: activity.id)
        }
    }
}

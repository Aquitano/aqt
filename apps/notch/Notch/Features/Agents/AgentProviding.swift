import Foundation
import NotchCore

@MainActor
protocol AgentProviding: AnyObject {
    var kind: AgentKind { get }

    var onSessions: (([AgentSession]) -> Void)? { get set }
    var onEvent: ((AgentEvent) -> Void)? { get set }

    var isEnabled: Bool { get }

    /// `stop()` discards transient sessions but leaves the integration installed.
    func start()
    func stop()

    func refresh()

    /// `enable()` writes the agent's config; `disable()` removes only this app's entries. Both are idempotent.
    func enable() throws
    func disable()

    func ingest(_ envelope: HookEnvelope, pid: pid_t)
}

struct AgentUsage: Equatable, Sendable {
    var fiveHourUsedPercent: Double
    var sevenDayUsedPercent: Double
    var fiveHourResetsAt: Date?
    var sevenDayResetsAt: Date?
}

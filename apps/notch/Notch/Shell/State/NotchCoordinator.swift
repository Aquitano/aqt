import Foundation
import NotchCore
import Observation

/// Owns one `NotchState` per display and keeps at most one expanded. App-level commands land here.
@MainActor
@Observable
final class NotchCoordinator {
    private(set) var states: [String: NotchState] = [:]

    @ObservationIgnored var defaultTab: (String) -> NotchState.ExpandedTab = { _ in .home }
    /// The display a command expands when none is open; the window controller answers with the pointer's.
    @ObservationIgnored var expansionTarget: () -> String? = { nil }
    @ObservationIgnored private let clock: any Clock<Duration>

    init(clock: any Clock<Duration> = ContinuousClock()) {
        self.clock = clock
    }

    var expandedKey: String? {
        states.first { $0.value.isExpanded }?.key
    }

    var expanded: NotchState? {
        expandedKey.flatMap { states[$0] }
    }

    var isVisible: Bool {
        states.values.contains { $0.isVisible }
    }

    /// A display that appears while the notch is showing starts compact like the others.
    @discardableResult
    func register(displayKey: String) -> NotchState {
        if let existing = states[displayKey] {
            return existing
        }
        let state = NotchState(clock: clock)
        state.defaultTab = { [weak self] in self?.defaultTab(displayKey) ?? .home }
        state.expandedTab = expanded?.expandedTab ?? defaultTab(displayKey)
        state.onExpand = { [weak self] state in self?.compactOthers(than: state) }
        if isVisible {
            state.showCompact()
        }
        states[displayKey] = state
        return state
    }

    func unregister(displayKey: String) {
        states[displayKey] = nil
    }

    func expand() {
        target()?.expand()
    }

    func hide() {
        states.values.forEach { $0.hide() }
    }

    func showCompact() {
        states.values.forEach { $0.showCompact() }
    }

    func toggle() {
        isVisible ? hide() : expand()
    }

    func collapseImmediately() {
        expanded?.collapseImmediately()
    }

    func select(tab: NotchState.ExpandedTab) {
        target()?.select(tab: tab)
    }

    private func target() -> NotchState? {
        expanded
            ?? expansionTarget().flatMap { states[$0] }
            ?? states.keys.sorted().first.flatMap { states[$0] }
    }

    private func compactOthers(than state: NotchState) {
        for other in states.values where other !== state {
            switch other.presentation {
            case .hidden: other.showCompact()
            case .expanded: other.collapseImmediately()
            case .compact: break
            }
        }
    }
}

import NotchCore
import SwiftUI

enum DropZone: Hashable {
    case keep // stage on the shelf
    case share // share immediately via the configured method
}

@MainActor
@Observable
final class NotchState {
    enum Presentation: Equatable {
        case hidden // panel ordered out, fully click-through
        case compact // the pill / now-playing sliver hugging the bezel
        case expanded // full panel
    }

    typealias ExpandedTab = NotchTab

    var presentation: Presentation = .hidden
    var isHovering: Bool = false
    var expandedTab: ExpandedTab = .home

    /// Injected so this file compiles into the host-less test target, which has no Settings.
    @ObservationIgnored var defaultTab: () -> ExpandedTab = { .home }

    /// Called synchronously just before this machine expands, so the owner can
    /// compact every other display's machine.
    @ObservationIgnored var onExpand: ((NotchState) -> Void)?

    /// Pins the panel open, so a flickering hover cannot pull the drop target out from under the drag.
    var isDropActive: Bool = false

    var activeDropZone: DropZone?
    var activeDropRepresentation: TrayRepresentationKind?
    var isOptionMoveActive = false

    /// Keeps the expanded body mounted until the close animation ends.
    var isCollapsing: Bool = false

    /// The transition helpers run outside the SwiftUI environment, so the root view mirrors the setting here.
    var reduceMotion: Bool = false

    var isExpanded: Bool {
        presentation == .expanded
    }

    var isVisible: Bool {
        presentation != .hidden
    }

    /// Every grace period sleeps on this clock, so tests drive them by hand.
    @ObservationIgnored private let clock: any Clock<Duration>

    init(clock: any Clock<Duration> = ContinuousClock()) {
        self.clock = clock
    }

    func hoverChanged(_ hovering: Bool) {
        isHovering = hovering
        if hovering {
            hoverExpand()
        } else {
            collapse()
        }
    }

    /// The grace period absorbs a pointer that briefly leaves the content rect on its way inside it.
    private var collapseTask: Task<Void, Never>?

    /// A tab switch can shrink the panel out from under a stationary pointer. Hover-out collapses wait this out, so
    /// that exit does not close the panel just clicked.
    private var resizeHoldTask: Task<Void, Never>?

    private var collapsingResetTask: Task<Void, Never>?

    /// The delay lets a scroll or middle click cycle activities and ignores a cursor that only skims the menu bar.
    private var expandTask: Task<Void, Never>?

    func expand() {
        cancelPendingExpand()
        collapseTask?.cancel()
        collapseTask = nil
        endCollapsing()
        guard presentation != .expanded else { return }
        onExpand?(self)
        withAnimation(NotchAnimation.open(reduceMotion: reduceMotion)) {
            presentation = .expanded
        }
    }

    func hoverExpand() {
        collapseTask?.cancel()
        collapseTask = nil
        guard presentation != .expanded else { return }
        expandTask?.cancel()
        expandTask = Task { @MainActor [weak self] in
            try? await self?.clock.sleep(for: .milliseconds(210))
            guard let self, !Task.isCancelled else { return }
            self.expandTask = nil
            self.endCollapsing()
            guard self.presentation != .expanded else { return }
            self.onExpand?(self)
            withAnimation(NotchAnimation.open(reduceMotion: self.reduceMotion)) {
                self.presentation = .expanded
            }
        }
    }

    func cancelPendingExpand() {
        expandTask?.cancel()
        expandTask = nil
    }

    /// SwiftUI's drop targeting is unreliable when the panel turns interactive partway through a drag, so the window
    /// controller drives this.
    func beginDropTargeting() {
        isDropActive = true
        expand()
        select(tab: .tray)
    }

    func endDropTargeting() {
        // Leave `activeDropZone` for the drop delegate to consume. Mouse-up fires
        // both this (via the window controller) and SwiftUI's performDrop; clearing
        // the zone here would race that and misroute the drop to the shelf.
        isDropActive = false
        activeDropRepresentation = nil
        isOptionMoveActive = false
    }

    /// Never `.hidden`: with the panel ordered out, hovering the notch could not reopen it.
    func collapse() {
        guard !isDropActive else { return }
        cancelPendingExpand()
        collapseTask?.cancel()
        let hold = resizeHoldTask
        collapseTask = Task { @MainActor [weak self] in
            await hold?.value
            try? await self?.clock.sleep(for: .milliseconds(160))
            guard let self, !Task.isCancelled else { return }
            self.collapseTask = nil
            // The pointer may have settled back onto the moved surface during
            // the hold without a fresh hover event cancelling this task.
            guard !self.isHovering else { return }
            self.performCollapse()
        }
    }

    /// For when another window is about to replace the notch; the hover-exit grace period would leave the panel
    /// behind it.
    func collapseImmediately() {
        guard !isDropActive else { return }
        cancelPendingExpand()
        collapseTask?.cancel()
        collapseTask = nil
        performCollapse()
    }

    private func performCollapse() {
        let target: Presentation = .compact
        guard presentation != target else { return }
        // Set before the state flips so the expanded body stays mounted through the close. The tab resets after the
        // close, or the body cross-fades to home while it shrinks.
        let wasExpanded = presentation == .expanded
        if wasExpanded {
            holdCollapsing()
        } else {
            expandedTab = defaultTab()
        }
        withAnimation(NotchAnimation.close(reduceMotion: reduceMotion)) {
            presentation = target
        }
    }

    private func holdCollapsing() {
        isCollapsing = true
        collapsingResetTask?.cancel()
        collapsingResetTask = Task { @MainActor [weak self] in
            try? await self?.clock.sleep(for: .seconds(NotchAnimation.closeDuration + 0.1))
            guard let self, !Task.isCancelled else { return }
            self.isCollapsing = false
            self.expandedTab = self.defaultTab()
        }
    }

    private func endCollapsing() {
        collapsingResetTask?.cancel()
        collapsingResetTask = nil
        isCollapsing = false
    }

    func showCompact() {
        guard presentation == .hidden else { return }
        withAnimation(NotchAnimation.morph(reduceMotion: reduceMotion)) {
            presentation = .compact
        }
    }

    func hide() {
        cancelPendingExpand()
        collapseTask?.cancel()
        collapseTask = nil
        endCollapsing()
        guard presentation != .hidden else { return }
        withAnimation(NotchAnimation.close(reduceMotion: reduceMotion)) {
            presentation = .hidden
            expandedTab = defaultTab()
        }
    }

    func select(tab: ExpandedTab) {
        guard tab != expandedTab else { return }
        resizeHoldTask?.cancel()
        resizeHoldTask = Task { [clock] in try? await clock.sleep(for: .milliseconds(700)) }
        withAnimation(NotchAnimation.morph(reduceMotion: reduceMotion)) {
            expandedTab = tab
        }
    }
}

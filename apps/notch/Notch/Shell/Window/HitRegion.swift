import AppKit
import NotchCore

struct LayoutSnapshot: Equatable {
    var presentation: NotchState.Presentation
    var notch: CGSize
    var expandedWidth: CGFloat = NotchMetrics.expandedWidth
    var panelFrame: CGRect
    var tab: NotchState.ExpandedTab
    var hasInfoRow: Bool
    var trayEmpty: Bool
    var compact: NotchLayout.CompactContent
    var dropActive: Bool
    /// The floating capsule sits below the blob, so the clickable region must extend down to cover it.
    var tabBarStyle: TabBarStyle = .inside
}

enum HitRegion {
    static func rect(_ snapshot: LayoutSnapshot) -> CGRect {
        let size = NotchLayout.contentSize(
            presentation: snapshot.presentation,
            notch: snapshot.notch,
            expandedWidth: snapshot.expandedWidth,
            tab: snapshot.tab,
            hasInfoRow: snapshot.hasInfoRow,
            trayEmpty: snapshot.trayEmpty,
            compact: snapshot.compact,
            dropActive: snapshot.dropActive,
            tabBarStyle: snapshot.tabBarStyle
        )
        // The drop chooser replaces the tabs, so the dock (and its region) is
        // only present outside a drag.
        let dockAllowance: CGFloat =
            snapshot.presentation == .expanded && snapshot.tabBarStyle == .floating && !snapshot.dropActive
                ? NotchLayout.floatingDockGap + NotchLayout.floatingDockHeight
                : 0
        return CGRect(
            x: snapshot.panelFrame.midX - size.width / 2,
            y: snapshot.panelFrame.maxY - size.height - dockAllowance,
            width: size.width,
            height: size.height + dockAllowance
        )
    }
}

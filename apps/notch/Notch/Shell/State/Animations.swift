import AppKit
import NotchCore
import SwiftUI

enum NotchAnimation {
    static func open(reduceMotion: Bool) -> Animation {
        reduceMotion ? .smooth(duration: 0.35) : .bouncy(duration: 0.4)
    }

    /// Duration of the close/collapse. Also gates how long the expanded content
    /// stays mounted (fading, clipped by the blob) before it is dropped.
    static let closeDuration: TimeInterval = 0.4

    static func close(reduceMotion _: Bool) -> Animation {
        .smooth(duration: closeDuration)
    }

    static func morph(reduceMotion: Bool) -> Animation {
        reduceMotion ? .smooth(duration: 0.35) : .snappy(duration: 0.4)
    }

    /// One-shot pop for a new track / new activity. Used as a phaseAnimator curve.
    static let pop: Animation = .spring(response: 0.32, dampingFraction: 0.55)

    static func hoverGrow(reduceMotion: Bool) -> Animation {
        reduceMotion ? .smooth(duration: 0.2) : .spring(response: 0.28, dampingFraction: 0.72)
    }
}

enum NotchMetrics {
    static let fallbackNotchSize = CGSize(width: 210, height: 32)

    static let horizontalPadding: CGFloat = 360
    static let verticalDrop: CGFloat = 420

    static let compactCornerRadius: CGFloat = 12
    static let expandedCornerRadius: CGFloat = 24

    static let expandedWidth: CGFloat = 540

    /// How far the visible body starts in from each edge, matching the curve in `NotchShape.path`. Content inside
    /// the blob must clear it or it slips under the rounded corner.
    static func shoulderInset(width: CGFloat, notchWidth: CGFloat) -> CGFloat {
        guard notchWidth > 0 else { return 0 }
        return min(width / 2, max(0, (width - notchWidth) / 18))
    }
}

/// The SwiftUI tree lays out from this and the window controller scopes the clickable region from it, so the panel
/// never swallows clicks outside the visible content.
enum NotchLayout {
    /// No Dynamic Type: the pill must fit the physical notch strip, whose height does not scale.
    static let compactLabelFontSize: CGFloat = 12

    static let compactHorizontalPadding: CGFloat = 18

    /// The shoulder grows with the blob's width, so a fixed padding would let the leading icon slide under the
    /// corner while the blob is wide.
    static let compactShoulderGap: CGFloat = 9

    static func compactOuterPadding(width: CGFloat, notchWidth: CGFloat) -> CGFloat {
        max(
            compactHorizontalPadding,
            NotchMetrics.shoulderInset(width: width, notchWidth: notchWidth) + compactShoulderGap
        )
    }

    static let compactSlotInset: CGFloat = 12

    enum CompactContent: Equatable {
        case none
        case media
        /// Sized once for the widest status label, so a status change never resizes the pill.
        case agent(count: Int)
        case activity(label: String)
    }

    /// Media wins over an activity, as in `CompactView`.
    static func compactContent(
        hasMedia: Bool,
        agentCount: Int?,
        activityLabel: String?,
        trayItemCount: Int = 0
    ) -> CompactContent {
        if hasMedia {
            return .media
        }
        if let agentCount {
            return .agent(count: agentCount)
        }
        if let label = activityLabel {
            return .activity(label: label)
        }
        if trayItemCount > 0 {
            return .activity(label: trayItemCount == 1 ? "1 item" : "\(trayItemCount) items")
        }
        return .none
    }

    // Shared by the reserved width and the views that draw it.
    static let agentGlyphWidth: CGFloat = 13.5
    static let agentStatusGap: CGFloat = 7
    static let agentCountGap: CGFloat = 5
    static let agentSessionsFontSize: CGFloat = 11

    static func compactAgentSlotWidth(count: Int) -> CGFloat {
        let strip = agentGlyphWidth
        let statusFont = NSFont.systemFont(ofSize: compactLabelFontSize, weight: .medium)
        // Mirrors ActivityPresenter.agentCompactStatus's possible labels.
        let widestStatus = ["Running", "Editing", "Working", "Needs you", "Done", "Idle"]
            .map { ($0 as NSString).size(withAttributes: [.font: statusFont]).width }
            .max() ?? 60
        let leading = strip + agentStatusGap + widestStatus
        let countFont = NSFont.systemFont(ofSize: compactLabelFontSize, weight: .bold)
        let sessionsFont = NSFont.monospacedSystemFont(ofSize: agentSessionsFontSize, weight: .medium)
        let trailing = ("\(min(max(count, 1), 99))" as NSString)
            .size(withAttributes: [.font: countFont]).width
            + agentCountGap
            + ("sessions" as NSString).size(withAttributes: [.font: sessionsFont]).width
        return min(max(leading, trailing), 170) + compactSlotInset
    }

    /// Both sides reserve the same width so the gap stays aligned with the physical notch. The label is clamped so a
    /// long name truncates.
    static func compactSlotWidth(_ content: CompactContent) -> CGFloat {
        switch content {
        case .none:
            return 0
        case .media:
            return 47
        case let .agent(count):
            return compactAgentSlotWidth(count: count)
        case let .activity(label):
            let font = NSFont.systemFont(ofSize: compactLabelFontSize, weight: .medium)
            let measured = (label as NSString).size(withAttributes: [.font: font]).width
            return min(max(measured, 30), 120) + compactSlotInset
        }
    }

    /// An estimate for the first frame and the hit region; the on-screen pill refines it from its measured content.
    static func compactExtraWidth(_ content: CompactContent) -> CGFloat {
        content == .none ? 0 : ceil(compactSlotWidth(content) * 2) + compactHorizontalPadding * 2
    }

    static func expandedBodyHeight(tab: NotchState.ExpandedTab, hasInfoRow: Bool, trayEmpty: Bool) -> CGFloat {
        switch tab {
        case .home: hasInfoRow ? 296 : 175
        case .agents: 320
        case .media: 220
        case .timer: 240
        case .tray: trayEmpty ? 204 : 286
        }
    }

    static let dropChooserHeight: CGFloat = 188

    /// Height the in-blob tab strip takes. The other styles draw outside the body, so the blob gives this back.
    static let tabStripAllowance: CGFloat = 52
    static let floatingDockGap: CGFloat = 8
    static let floatingDockHeight: CGFloat = 44

    /// The menu-bar band can be unreliable about clicks this close to the bezel; raise this if they turn out flaky.
    static let shoulderRowTopInset: CGFloat = 0

    static func contentSize(
        presentation: NotchState.Presentation,
        notch: CGSize,
        expandedWidth: CGFloat = NotchMetrics.expandedWidth,
        tab: NotchState.ExpandedTab,
        hasInfoRow: Bool,
        trayEmpty: Bool,
        compact: CompactContent,
        dropActive: Bool = false,
        tabBarStyle: TabBarStyle = .inside
    ) -> CGSize {
        switch presentation {
        case .hidden:
            return notch
        case .compact:
            return CGSize(
                width: notch.width + compactExtraWidth(compact),
                height: notch.height + (compact == .none ? 0 : 4)
            )
        case .expanded:
            let body = dropActive
                ? dropChooserHeight
                : expandedBodyHeight(tab: tab, hasInfoRow: hasInfoRow, trayEmpty: trayEmpty)
                - (tabBarStyle == .inside ? 0 : tabStripAllowance)
            return CGSize(width: expandedWidth, height: body + notch.height)
        }
    }
}

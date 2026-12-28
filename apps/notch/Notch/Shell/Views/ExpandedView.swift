import AppKit
import NotchCore
import SwiftUI

/// One `GlassEffectContainer` lets the tab strip and the cards blend. The shoulder tabs stay outside it.
struct ExpandedView: View {
    let namespace: Namespace.ID

    @Environment(NotchState.self) private var state
    @Environment(Settings.self) private var settings
    @Environment(ScreenshotMonitor.self) private var screenshots

    @Environment(\.notchGeometry) private var notchSize
    @Environment(\.notchExpandedWidth) private var expandedWidth

    var body: some View {
        GlassEffectContainer(spacing: 10) {
            VStack(spacing: 12) {
                if !state.isDropActive, settings.notch.tabBarStyle == .inside {
                    NotchTabStrip()
                }
                content
            }
            // The blob insets its edges by shoulderInset, so the padding adds it back to keep a 12pt visible margin.
            .padding(.horizontal, 12 + NotchMetrics.shoulderInset(
                width: expandedWidth, notchWidth: notchSize.width
            ))
            .padding(.bottom, 12)
            // Clears the menu-bar band, which eats clicks near the notch.
            .padding(.top, notchSize.height + 14)
        }
        .foregroundStyle(.white)
        .tint(.white)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .overlay(alignment: .top) {
            if settings.notch.tabBarStyle == .shoulders, !state.isDropActive {
                NotchShoulderTabs()
                    .padding(.top, NotchLayout.shoulderRowTopInset)
            }
        }
    }

    @ViewBuilder
    private var content: some View {
        if state.isDropActive {
            DropChooserView()
        } else {
            switch state.expandedTab {
            case .home:
                home
            case .agents:
                AgentsView()
            case .media:
                MediaPlayerView(namespace: namespace)
            case .timer:
                TimerPanelView()
            case .tray:
                TrayView()
            }
        }
    }

    private var home: some View {
        VStack(spacing: 10) {
            if !screenshots.candidates.isEmpty {
                ScreenshotCandidateCard()
            }
            WidgetGridView()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    }
}

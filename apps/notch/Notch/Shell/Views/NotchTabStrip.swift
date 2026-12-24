import AppKit
import NotchCore
import SwiftUI

struct NotchTabStrip: View {
    /// Needs its own glass and shadow because it sits over the desktop.
    var floating = false

    @Environment(NotchState.self) private var state
    @Environment(Settings.self) private var settings

    @Environment(\.openSettings) private var openSettings

    @Namespace private var tabNamespace

    var body: some View {
        HStack(spacing: 4) {
            ForEach(settings.openableTabs) { tab in
                tabButton(tab)
            }
            gearButton
        }
        .padding(4)
        .glassEffect(.regular, in: .capsule)
        .shadow(color: .black.opacity(floating ? 0.35 : 0), radius: 12, y: 4)
    }

    private func tabButton(_ tab: NotchState.ExpandedTab) -> some View {
        let selected = state.expandedTab == tab
        return Button {
            Haptics.tap(.levelChange)
            state.select(tab: tab)
        } label: {
            PixelIcon(
                systemName: tab.symbol,
                size: 16,
                tint: selected ? Color.white : Color.white.opacity(0.5)
            )
            .frame(width: 46, height: 32)
            .background {
                if selected {
                    Capsule(style: .continuous)
                        .fill(.white.opacity(0.18))
                        .matchedGeometryEffect(id: "tabSelection", in: tabNamespace)
                }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(tab.rawValue.capitalized)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var gearButton: some View {
        Button {
            openSettings.collapsing(state)
        } label: {
            PixelIcon(
                systemName: "gearshape",
                size: 16,
                tint: Color.white.opacity(0.5)
            )
            .frame(width: 46, height: 32)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Settings")
    }
}

extension OpenSettingsAction {
    /// Collapses first and activates the app; without both, the window opens buried behind the panel or the frontmost
    /// app.
    func collapsing(_ state: NotchState) {
        Haptics.tap(.levelChange)
        state.collapseImmediately()
        NSApp.activate(ignoringOtherApps: true)
        self()
    }
}

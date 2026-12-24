import AppKit
import NotchCore
import SwiftUI

struct NotchShoulderTabs: View {
    @Environment(NotchState.self) private var state
    @Environment(Settings.self) private var settings

    @Environment(\.notchGeometry) private var notchSize
    @Environment(\.notchExpandedWidth) private var expandedWidth
    @Environment(\.openSettings) private var openSettings

    @Namespace private var selectionNamespace
    @State private var hovered: Item?

    private enum Item: Hashable {
        case tab(NotchState.ExpandedTab)
        case settings
    }

    private static let iconSize: CGFloat = 16
    private static let tabWidth: CGFloat = 40
    private static let underlineSize = CGSize(width: 14, height: 2.5)
    private static let underlineGap: CGFloat = 3

    var body: some View {
        let (leading, trailing) = shoulders
        return HStack(spacing: 0) {
            HStack(spacing: 0) {
                ForEach(leading, content: tabButton)
            }
            Spacer(minLength: 0)
            // The blob underneath takes the clicks here.
            Color.clear.frame(width: notchSize.width).allowsHitTesting(false)
            Spacer(minLength: 0)
            HStack(spacing: 0) {
                ForEach(trailing, content: tabButton)
                settingsButton
            }
        }
        .frame(height: notchSize.height)
        // Each button carries 12pt of slack around its glyph, which puts the icons on the body's margin.
        .padding(.horizontal, NotchMetrics.shoulderInset(
            width: expandedWidth, notchWidth: notchSize.width
        ))
        .animation(.easeOut(duration: 0.15), value: hovered)
    }

    /// The gear takes a trailing slot, so it counts when picking where to cut.
    private var shoulders: (leading: [NotchState.ExpandedTab], trailing: [NotchState.ExpandedTab]) {
        let tabs = settings.openableTabs
        let cut = (tabs.count + 2) / 2
        return (Array(tabs.prefix(cut)), Array(tabs.dropFirst(cut)))
    }

    private func tabButton(_ tab: NotchState.ExpandedTab) -> some View {
        let selected = state.expandedTab == tab
        return button(
            symbol: tab.symbol,
            item: .tab(tab),
            selected: selected,
            label: tab.title
        ) {
            Haptics.tap(.levelChange)
            state.select(tab: tab)
        }
    }

    private var settingsButton: some View {
        button(symbol: "gearshape", item: .settings, selected: false, label: "Settings") {
            openSettings.collapsing(state)
        }
    }

    private func button(
        symbol: String,
        item: Item,
        selected: Bool,
        label: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            VStack(spacing: Self.underlineGap) {
                PixelIcon(systemName: symbol, size: Self.iconSize, tint: .white)
                    .opacity(brightness(of: item, selected: selected))
                underline(selected: selected)
            }
            .frame(width: Self.tabWidth, height: notchSize.height)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .onHover { inside in
            if inside {
                hovered = item
            } else if hovered == item {
                hovered = nil
            }
        }
        .accessibilityLabel(label)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    /// Unselected buttons keep a clear stand-in so switching tabs never shifts the icons.
    @ViewBuilder
    private func underline(selected: Bool) -> some View {
        if selected {
            Capsule(style: .continuous)
                .fill(.white)
                .frame(width: Self.underlineSize.width, height: Self.underlineSize.height)
                .matchedGeometryEffect(id: "shoulderSelection", in: selectionNamespace)
        } else {
            Color.clear
                .frame(width: Self.underlineSize.width, height: Self.underlineSize.height)
        }
    }

    private func brightness(of item: Item, selected: Bool) -> Double {
        if selected {
            return 1
        }
        return hovered == item ? 0.72 : 0.4
    }
}

import AppKit
import NotchCore
import SwiftUI
import UniformTypeIdentifiers

struct NotchRootView: View {
    var showsHUD = true
    @Environment(AppEnvironment.self) private var env
    @Environment(NotchState.self) private var state
    @Environment(HUDManager.self) private var hud
    @Environment(TrayManager.self) private var tray
    @Environment(Settings.self) private var settings

    @Environment(\.notchGeometry) private var notchSize
    @Environment(\.notchExpandedWidth) private var expandedWidth
    @Environment(\.notchUsesVirtualChrome) private var usesVirtualChrome
    @Environment(\.notchDisplayKey) private var displayKey
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @Namespace private var morph

    var body: some View {
        ZStack(alignment: .top) {
            Color.clear.allowsHitTesting(false)

            if showsHUD && hud.isVisible {
                HUDOverlayView(namespace: morph)
                    .padding(.top, notchSize.height + 12)
                    .transition(.opacity.combined(with: .move(edge: .top)))
                    .zIndex(1)
            }

            notchContent
                .zIndex(2)

            // Mounted through the whole close, like the expanded body.
            if settings.notch.tabBarStyle == .floating, state.isExpanded || state.isCollapsing, !state.isDropActive {
                NotchTabStrip(floating: true)
                    .padding(.top, expandedSize.height + NotchLayout.floatingDockGap)
                    .opacity(state.isExpanded ? 1 : 0)
                    .zIndex(3)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .onChange(of: reduceMotion, initial: true) { _, newValue in
            state.reduceMotion = newValue
        }
        // One always-present drop surface: nested onDrop regions and SwiftUI's drop location are both unreliable
        // here, so the field is resolved from the cursor's screen position (see `dropZoneAtCursor`).
        .onDrop(of: TrayDropCapabilities.acceptedTypes, delegate: NotchDropDelegate(
            state: state,
            resolveZone: { env.windowController?.dropZoneAtCursor() ?? .keep },
            moveEnabled: { settings.tray.moveEnabled },
            originalFileURLs: { env.windowController?.originalFileURLsForDrop() ?? [] },
            onKeep: { tray.handleDrop($0, moveOriginalURLs: $1) },
            onShare: { env.shareDrop($0) }
        ))
    }

    private var notchContent: some View {
        let expanded = state.presentation == .expanded
        let size = currentSize
        let bottomRadius = expanded ? NotchMetrics.expandedCornerRadius : NotchMetrics.compactCornerRadius
        let hoverGrow = state.presentation == .compact && state.isHovering && !state.isDropActive

        return ZStack {
            NotchShape(
                topRadius: NotchMetrics.compactCornerRadius,
                bottomRadius: bottomRadius,
                usesVirtualChrome: usesVirtualChrome,
                notchWidth: notchSize.width
            )
            .fill(.black)
            .shadow(color: .black.opacity(expanded ? 0.45 : 0), radius: 18, y: 8)

            ZStack(alignment: .top) {
                // Kept mounted through the close and not removed by a `.transition`: a view being removed renders in
                // its own layer at its old size, where the blob's `clipShape` cannot clip it.
                if state.isExpanded || state.isCollapsing {
                    ExpandedView(namespace: morph)
                        .frame(width: expandedSize.width, height: expandedSize.height, alignment: .top)
                        .opacity(state.isExpanded ? 1 : 0)
                        .accessibilityAction(named: "Collapse notch") {
                            state.collapse()
                        }
                }

                if state.presentation == .compact {
                    CompactView(namespace: morph)
                        .frame(width: size.width, height: size.height, alignment: .top)
                        .transition(.opacity)
                        // The pill expands on hover only, which VoiceOver can't do;
                        // expose it as a button whose activation opens the panel.
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel("Notch")
                        .accessibilityAddTraits(.isButton)
                        .accessibilityAction { state.expand() }
                        .accessibilityAction(named: "Expand notch") { state.expand() }
                }
            }
            .frame(width: size.width, height: size.height, alignment: .top)
            .clipShape(NotchShape(
                topRadius: NotchMetrics.compactCornerRadius,
                bottomRadius: bottomRadius,
                usesVirtualChrome: usesVirtualChrome,
                notchWidth: notchSize.width
            ))
        }
        .frame(width: size.width, height: size.height)
        .scaleEffect(hoverGrow ? 1.06 : 1.0, anchor: .top)
        .animation(NotchAnimation.hoverGrow(reduceMotion: state.reduceMotion), value: hoverGrow)
        .contentShape(NotchShape(
            topRadius: NotchMetrics.compactCornerRadius,
            bottomRadius: bottomRadius,
            usesVirtualChrome: usesVirtualChrome,
            notchWidth: notchSize.width
        ))
        .frame(maxWidth: .infinity, alignment: .center)
    }

    private var currentSize: CGSize {
        NotchLayout.contentSize(
            presentation: state.presentation,
            notch: notchSize,
            expandedWidth: expandedWidth,
            tab: state.expandedTab,
            hasInfoRow: settings.hasInfoRowWidgets(for: displayKey),
            trayEmpty: tray.items.isEmpty,
            compact: env.compactContent,
            dropActive: state.isDropActive,
            tabBarStyle: settings.notch.tabBarStyle
        )
    }

    private var expandedSize: CGSize {
        NotchLayout.contentSize(
            presentation: .expanded,
            notch: notchSize,
            expandedWidth: expandedWidth,
            tab: state.expandedTab,
            hasInfoRow: settings.hasInfoRowWidgets(for: displayKey),
            trayEmpty: tray.items.isEmpty,
            compact: .media,
            dropActive: state.isDropActive,
            tabBarStyle: settings.notch.tabBarStyle
        )
    }
}

private struct NotchDropDelegate: DropDelegate {
    let state: NotchState
    let resolveZone: () -> DropZone
    let moveEnabled: () -> Bool
    let originalFileURLs: () -> [URL]
    let onKeep: ([NSItemProvider], [URL]) -> Bool
    let onShare: ([NSItemProvider]) -> Bool

    func validateDrop(info: DropInfo) -> Bool {
        info.hasItemsConforming(to: TrayDropCapabilities.acceptedTypes)
    }

    func dropEntered(info _: DropInfo) {
        // Backup: the window controller normally opens the chooser first.
        state.beginDropTargeting()
    }

    func dropExited(info _: DropInfo) {
        // If the controller missed the enter it also misses the exit, and `isDropActive` would pin the panel open.
        state.endDropTargeting()
        state.collapse()
    }

    func dropUpdated(info _: DropInfo) -> DropProposal? {
        let canMove = moveEnabled()
            && NSEvent.modifierFlags.contains(.option)
            && !originalFileURLs().isEmpty
        return DropProposal(operation: canMove ? .move : .copy)
    }

    func performDrop(info: DropInfo) -> Bool {
        let target = resolveZone()
        let providers = info.itemProviders(for: TrayDropCapabilities.acceptedTypes)
        state.activeDropZone = nil
        state.isDropActive = false
        let moveURLs = moveEnabled() && NSEvent.modifierFlags.contains(.option)
            ? originalFileURLs() : []
        let accepted = target == .share ? onShare(providers) : onKeep(providers, moveURLs)
        if accepted {
            Haptics.tap(.alignment)
        }
        Log.tray.notice("drop routed to \(target == .share ? "share" : "keep")")
        return accepted
    }
}

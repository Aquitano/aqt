import AppKit
import NotchCore
import SwiftUI

@MainActor
final class NotchPanelHost {
    let displayKey: String
    let state: NotchState
    let panel: NotchPanel
    let hoverSensor: HoverSensorPanel

    private let env: AppEnvironment
    private let contentView: NotchContentView
    private let hostingView: NSHostingView<AnyView>
    private(set) var geometry: ScreenGeometry
    private var showsHUD = false
    private var controlsSharedRendering = false

    var onPointerEvent: (() -> Void)?
    var onHoverSensorEntered: (() -> Void)?

    init(env: AppEnvironment, geometry: ScreenGeometry, state: NotchState) {
        self.env = env
        self.displayKey = geometry.display.key
        self.geometry = geometry
        self.state = state
        self.panel = NotchPanel(contentRect: geometry.panelFrame)
        self.hoverSensor = HoverSensorPanel()
        self.hostingView = NSHostingView(rootView: AnyView(EmptyView()))
        // Sized up front: autoresizing a subview out of a zero-sized superview
        // produces garbage frames, and the panel only resizes the content view
        // when it is attached.
        let contentFrame = NSRect(origin: .zero, size: geometry.panelFrame.size)
        self.contentView = NotchContentView(frame: contentFrame)
        hoverSensor.onEnter = { [weak self] in self?.onHoverSensorEntered?() }

        hostingView.frame = contentFrame
        hostingView.autoresizingMask = [.width, .height]
        hostingView.sizingOptions = []
        contentView.addSubview(hostingView)
        contentView.trackPointer()
        contentView.onPointerEvent = { [weak self] in self?.onPointerEvent?() }
        panel.contentView = contentView
        panel.ignoresMouseEvents = true

        rebuildRoot()
    }

    func update(
        geometry: ScreenGeometry,
        showsHUD: Bool,
        controlsSharedRendering: Bool
    ) {
        let geometryChanged = geometry != self.geometry
        let roleChanged = showsHUD != self.showsHUD
            || controlsSharedRendering != self.controlsSharedRendering
        self.geometry = geometry
        self.showsHUD = showsHUD
        self.controlsSharedRendering = controlsSharedRendering

        if geometryChanged {
            panel.setFrame(geometry.panelFrame, display: true)
            contentView.frame = NSRect(origin: .zero, size: geometry.panelFrame.size)
            hostingView.frame = contentView.bounds
        }
        if geometryChanged || roleChanged {
            rebuildRoot()
        }
    }

    func applyVisibility(hudVisible: Bool) {
        let shouldShow = state.presentation != .hidden || (showsHUD && hudVisible)
        if shouldShow {
            if !panel.isVisible {
                panel.orderFrontRegardless()
            }
        } else {
            panel.orderOut(nil)
        }
    }

    func orderOut() {
        panel.orderOut(nil)
        hoverSensor.orderOut(nil)
    }

    private func rebuildRoot() {
        let root = NotchRootView(showsHUD: showsHUD)
            .environment(\.notchGeometry, geometry.notchSize)
            .environment(\.notchExpandedWidth, geometry.expandedWidth)
            .environment(\.notchUsesVirtualChrome, geometry.usesVirtualChrome)
            .environment(\.notchControlsSharedRendering, controlsSharedRendering)
            .environment(\.notchDisplayKey, displayKey)
            .injectNotchEnvironment(env, state: state)
        hostingView.rootView = AnyView(root)
    }
}

private final class NotchContentView: NSView {
    var onPointerEvent: (() -> Void)?

    override func mouseEntered(with _: NSEvent) {
        onPointerEvent?()
    }

    override func mouseMoved(with _: NSEvent) {
        onPointerEvent?()
    }

    override func mouseExited(with _: NSEvent) {
        onPointerEvent?()
    }
}

extension NSView {
    /// `.inVisibleRect` keeps the area on the view's bounds, so one call at setup is enough.
    func trackPointer() {
        addTrackingArea(NSTrackingArea(
            rect: .zero,
            options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways, .inVisibleRect],
            owner: self
        ))
    }
}

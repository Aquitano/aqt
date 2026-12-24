import AppKit

/// Sits one level below a `NotchPanel` over the compact pill. While the notch panel ignores mouse events, the
/// window server hands the pointer to this one, so the app only wakes when the pointer reaches the pill.
@MainActor
final class HoverSensorPanel: NSPanel {
    var onEnter: (() -> Void)?

    init() {
        super.init(
            contentRect: .zero,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isFloatingPanel = true
        level = NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue + 2)
        collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        backgroundColor = .clear
        isOpaque = false
        hasShadow = false
        isMovable = false
        isReleasedWhenClosed = false
        hidesOnDeactivate = false
        animationBehavior = .none
        ignoresMouseEvents = false
        acceptsMouseMovedEvents = true

        let view = SensorView()
        view.trackPointer()
        view.onEnter = { [weak self] in self?.onEnter?() }
        contentView = view
    }

    override var canBecomeKey: Bool {
        false
    }

    override var canBecomeMain: Bool {
        false
    }

    func update(rect: NSRect?) {
        guard let rect, !rect.isEmpty else {
            if isVisible {
                orderOut(nil)
            }
            return
        }
        if frame != rect {
            setFrame(rect, display: false)
        }
        if !isVisible {
            orderFrontRegardless()
        }
    }
}

private final class SensorView: NSView {
    var onEnter: (() -> Void)?

    override func mouseEntered(with _: NSEvent) {
        onEnter?()
    }

    /// A pointer already resting on the pill when the sensor appears gets no
    /// enter event, only moves; treat any of them as an entry.
    override func mouseMoved(with _: NSEvent) {
        onEnter?()
    }

    override func mouseDown(with _: NSEvent) {
        onEnter?()
    }

    override func scrollWheel(with _: NSEvent) {
        onEnter?()
    }
}

import AppKit
import CoreGraphics
import NotchCore

/// Recreate on every screen-parameter notification; never keep an `NSScreen` across topology changes.
enum DisplayInventory {
    /// Never empty: with no usable screen it holds one stand-in.
    static func current() -> [DisplayDescriptor] {
        let displays = NSScreen.screens.compactMap(descriptor(for:))
        return displays.isEmpty ? [fallback()] : displays
    }

    private static func fallback() -> DisplayDescriptor {
        let screen = NSScreen.main ?? NSScreen.screens.first ?? NSScreen()
        return descriptor(for: screen) ?? DisplayDescriptor(
            key: "fallback-main",
            displayID: 0,
            name: "Main Display",
            frame: screen.frame,
            safeAreaTop: screen.safeAreaInsets.top,
            auxiliaryLeftWidth: screen.auxiliaryTopLeftArea?.width,
            auxiliaryRightWidth: screen.auxiliaryTopRightArea?.width,
            isBuiltIn: false,
            isMain: true
        )
    }

    static func displayKey(
        containing point: CGPoint,
        in inventory: [DisplayDescriptor]
    ) -> String? {
        inventory.first(where: { $0.frame.contains(point) })?.key
    }

    private static func descriptor(for screen: NSScreen) -> DisplayDescriptor? {
        let key = NSDeviceDescriptionKey("NSScreenNumber")
        guard let number = screen.deviceDescription[key] as? NSNumber else { return nil }
        let displayID = CGDirectDisplayID(number.uint32Value)
        let builtIn = CGDisplayIsBuiltin(displayID) != 0
        let name = screen.localizedName
        return DisplayDescriptor(
            key: DisplayDescriptor.stableKey(
                unitNumber: CGDisplayUnitNumber(displayID),
                vendor: CGDisplayVendorNumber(displayID),
                model: CGDisplayModelNumber(displayID),
                serial: CGDisplaySerialNumber(displayID),
                name: name,
                isBuiltIn: builtIn
            ),
            displayID: displayID,
            name: name,
            frame: screen.frame,
            safeAreaTop: screen.safeAreaInsets.top,
            auxiliaryLeftWidth: screen.auxiliaryTopLeftArea?.width,
            auxiliaryRightWidth: screen.auxiliaryTopRightArea?.width,
            isBuiltIn: builtIn,
            isMain: CGDisplayIsMain(displayID) != 0
        )
    }
}

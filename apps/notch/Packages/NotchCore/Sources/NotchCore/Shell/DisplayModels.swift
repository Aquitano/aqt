import CoreGraphics
import Foundation

package enum DisplayPlacement: String, Codable, CaseIterable, Identifiable, Sendable {
    case builtIn
    case main
    case all

    package var id: String {
        rawValue
    }

    package var title: String {
        switch self {
        case .builtIn: "Built-in Display"
        case .main: "Main Display"
        case .all: "All Displays"
        }
    }
}

package enum VirtualNotchMode: String, Codable, CaseIterable, Identifiable, Sendable {
    case automatic
    case always
    case never

    package var id: String {
        rawValue
    }

    package var title: String {
        switch self {
        case .automatic: "Automatic"
        case .always: "Always"
        case .never: "Never"
        }
    }

    package func usesVirtualChrome(for display: DisplayDescriptor) -> Bool {
        switch self {
        case .automatic: !display.hasPhysicalNotch
        case .always: true
        case .never: false
        }
    }
}

package struct DisplayProfile: Codable, Equatable, Sendable, Identifiable {
    package var displayKey: String
    package var compactWidthAdjustment: Double = 0
    package var compactHeightAdjustment: Double = 0
    package var horizontalOffset: Double = 0
    package var verticalOffset: Double = 0
    package var expandedWidthAdjustment: Double = 0
    /// nil follows the global setting. Raw values, because `Settings` owns the typed resolution.
    package var widgetLayout: [String]?
    package var defaultTab: String?

    package var id: String {
        displayKey
    }

    package static func standard(for displayKey: String) -> DisplayProfile {
        DisplayProfile(displayKey: displayKey)
    }

    package var normalized: DisplayProfile {
        var copy = self
        copy.compactWidthAdjustment = compactWidthAdjustment.clamped(to: -40 ... 160)
        copy.compactHeightAdjustment = compactHeightAdjustment.clamped(to: -6 ... 20)
        copy.horizontalOffset = horizontalOffset.clamped(to: -240 ... 240)
        copy.verticalOffset = verticalOffset.clamped(to: 0 ... 80)
        copy.expandedWidthAdjustment = expandedWidthAdjustment.clamped(to: -80 ... 180)
        return copy
    }
}

package extension Double {
    func clamped(to range: ClosedRange<Double>) -> Double {
        min(max(self, range.lowerBound), range.upperBound)
    }
}

package struct DisplayDescriptor: Equatable, Sendable {
    package let key: String
    package let displayID: UInt32
    package let name: String
    package let frame: CGRect
    package let safeAreaTop: CGFloat
    package let auxiliaryLeftWidth: CGFloat?
    package let auxiliaryRightWidth: CGFloat?
    package let isBuiltIn: Bool
    package let isMain: Bool

    package init(
        key: String,
        displayID: UInt32,
        name: String,
        frame: CGRect,
        safeAreaTop: CGFloat,
        auxiliaryLeftWidth: CGFloat?,
        auxiliaryRightWidth: CGFloat?,
        isBuiltIn: Bool,
        isMain: Bool
    ) {
        self.key = key
        self.displayID = displayID
        self.name = name
        self.frame = frame
        self.safeAreaTop = safeAreaTop
        self.auxiliaryLeftWidth = auxiliaryLeftWidth
        self.auxiliaryRightWidth = auxiliaryRightWidth
        self.isBuiltIn = isBuiltIn
        self.isMain = isMain
    }

    package var hasPhysicalNotch: Bool {
        safeAreaTop > 0
    }

    /// Public CoreGraphics exposes vendor/model/serial but not a persistent
    /// display UUID. Serial is stable across reconnects when the monitor reports
    /// one; otherwise the hardware unit number is a better fallback than the
    /// transient direct-display id and distinguishes identical online panels.
    package static func stableKey(
        unitNumber: UInt32,
        vendor: UInt32,
        model: UInt32,
        serial: UInt32,
        name: String,
        isBuiltIn: Bool
    ) -> String {
        if isBuiltIn {
            return "builtin-\(vendor)-\(model)-\(serial)"
        }
        if serial != 0 {
            return "display-\(vendor)-\(model)-\(serial)"
        }
        let normalizedName = name
            .lowercased()
            .unicodeScalars
            .map { CharacterSet.alphanumerics.contains($0) ? String($0) : "-" }
            .joined()
        let slug = normalizedName.split(separator: "-").joined(separator: "-")
        return "display-\(vendor)-\(model)-\(slug)-unit\(unitNumber)"
    }
}

/// Pure display-target resolution. Never relies on `NSScreen.screens` ordering.
package enum DisplaySelectionPolicy {
    package static func resolve(
        displays: [DisplayDescriptor],
        placement: DisplayPlacement,
        followActiveDisplay: Bool = false,
        activeDisplayKey: String? = nil
    ) -> [DisplayDescriptor] {
        // Main first, then built-in, so the first entry is also the fallback for a missing screen.
        let ordered = displays.sorted(by: displayOrder)
        if placement == .all {
            return ordered
        }
        let active = followActiveDisplay ? ordered.first { $0.key == activeDisplayKey } : nil
        let builtIn = placement == .builtIn ? ordered.first(where: \.isBuiltIn) : nil
        return (active ?? builtIn ?? ordered.first).map { [$0] } ?? []
    }

    private static func displayOrder(_ lhs: DisplayDescriptor, _ rhs: DisplayDescriptor) -> Bool {
        if lhs.isMain != rhs.isMain {
            return lhs.isMain
        }
        if lhs.isBuiltIn != rhs.isBuiltIn {
            return lhs.isBuiltIn
        }
        if lhs.frame.minX != rhs.frame.minX {
            return lhs.frame.minX < rhs.frame.minX
        }
        if lhs.frame.minY != rhs.frame.minY {
            return lhs.frame.minY > rhs.frame.minY
        }
        return lhs.key < rhs.key
    }
}

package enum DisplayHostPolicy {
    /// The first wanted display that still exists, else any display.
    package static func key(preferring wanted: String?..., in available: Set<String>) -> String? {
        wanted.compactMap(\.self).first(where: available.contains) ?? available.min()
    }
}

package enum DisplayHostMigrationInstruction: Equatable, Sendable {
    case keepPresentation
    case collapse
    case endTransientInteractionAndCollapse
    case restoreProgrammaticExpansion
}

package enum DisplayHostMigrationPolicy {
    package static func instruction(
        targetStillAvailable: Bool,
        wasExpanded: Bool,
        wasHovering: Bool,
        hasTransientInteraction: Bool
    ) -> DisplayHostMigrationInstruction {
        if targetStillAvailable {
            return .keepPresentation
        }
        if hasTransientInteraction {
            return .endTransientInteractionAndCollapse
        }
        guard wasExpanded else { return .keepPresentation }
        return wasHovering ? .collapse : .restoreProgrammaticExpansion
    }
}

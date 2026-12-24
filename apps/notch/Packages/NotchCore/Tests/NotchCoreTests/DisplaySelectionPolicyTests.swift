import CoreGraphics
@testable import NotchCore
import Testing

struct DisplaySelectionPolicyTests {
    private func display(
        _ key: String,
        x: CGFloat = 0,
        builtIn: Bool = false,
        main: Bool = false
    ) -> DisplayDescriptor {
        DisplayDescriptor(
            key: key,
            displayID: UInt32(abs(key.hashValue % 10000)),
            name: key,
            frame: CGRect(x: x, y: 0, width: 1920, height: 1080),
            safeAreaTop: builtIn ? 32 : 0,
            auxiliaryLeftWidth: nil,
            auxiliaryRightWidth: nil,
            isBuiltIn: builtIn,
            isMain: main
        )
    }

    struct Placement: Sendable {
        let placement: DisplayPlacement
        /// Left to right; `*` marks the main screen and `+` the built-in one.
        let screens: [String]
        var following: String?
        let expected: [String]
    }

    @Test(arguments: [
        Placement(placement: .builtIn, screens: ["b+", "x*"], expected: ["b"]),
        Placement(placement: .builtIn, screens: ["y", "x*"], expected: ["x"]), // lid closed
        Placement(placement: .main, screens: ["b+", "x"], expected: ["b"]), // no screen reports itself as main
        Placement(placement: .main, screens: [], expected: []),
        Placement(placement: .all, screens: ["y", "b*+", "x"], expected: ["b", "y", "x"]),
        Placement(placement: .builtIn, screens: ["b*+", "x"], following: "x", expected: ["x"]),
        Placement(placement: .builtIn, screens: ["b*+"], following: "unplugged", expected: ["b"]),
        Placement(placement: .all, screens: ["x*", "y"], following: "y", expected: ["x", "y"]),
    ])
    func placementPicksTargets(_ row: Placement) {
        let displays = row.screens.enumerated().map { index, name in
            display(
                String(name.prefix(1)), x: CGFloat(index) * 1920,
                builtIn: name.contains("+"), main: name.contains("*")
            )
        }
        for input in [displays, displays.reversed()] {
            let targets = DisplaySelectionPolicy.resolve(
                displays: input, placement: row.placement,
                followActiveDisplay: row.following != nil, activeDisplayKey: row.following
            )
            #expect(targets.map(\.key) == row.expected)
        }
    }

    @Test func displayProfileClampsEveryAdjustment() {
        let profile = DisplayProfile(
            displayKey: "display", compactWidthAdjustment: 999,
            compactHeightAdjustment: -999, horizontalOffset: 999,
            verticalOffset: -999, expandedWidthAdjustment: 999
        ).normalized
        #expect(profile.compactWidthAdjustment == 160)
        #expect(profile.compactHeightAdjustment == -6)
        #expect(profile.horizontalOffset == 240)
        #expect(profile.verticalOffset == 0)
        #expect(profile.expandedWidthAdjustment == 180)
    }

    @Test func automaticVirtualChromeOnlyTargetsNotchlessDisplays() {
        #expect(!VirtualNotchMode.automatic.usesVirtualChrome(
            for: display("built-in", builtIn: true)
        ))
        #expect(VirtualNotchMode.automatic.usesVirtualChrome(
            for: display("external")
        ))
    }

    @Test func explicitVirtualModesIgnoreDisplayHardware() {
        let physical = display("built-in", builtIn: true)
        let notchless = display("external")
        #expect(VirtualNotchMode.always.usesVirtualChrome(for: physical))
        #expect(VirtualNotchMode.always.usesVirtualChrome(for: notchless))
        #expect(!VirtualNotchMode.never.usesVirtualChrome(for: physical))
        #expect(!VirtualNotchMode.never.usesVirtualChrome(for: notchless))
    }

    @Test func stableKeySurvivesReconnectWhenSerialExists() {
        let before = DisplayDescriptor.stableKey(
            unitNumber: 7, vendor: 10, model: 20, serial: 30,
            name: "Studio Display", isBuiltIn: false
        )
        let after = DisplayDescriptor.stableKey(
            unitNumber: 99, vendor: 10, model: 20, serial: 30,
            name: "Studio Display", isBuiltIn: false
        )
        #expect(before == after)
    }

    @Test func seriallessIdenticalDisplaysRemainDistinctWhileOnline() {
        let first = DisplayDescriptor.stableKey(
            unitNumber: 7, vendor: 10, model: 20, serial: 0,
            name: "Generic Panel", isBuiltIn: false
        )
        let second = DisplayDescriptor.stableKey(
            unitNumber: 8, vendor: 10, model: 20, serial: 0,
            name: "Generic Panel", isBuiltIn: false
        )
        #expect(first != second)
    }

    @Test func hostKeepsItsWantedDisplayWhileConnected() {
        #expect(DisplayHostPolicy.key(preferring: "left", "right", in: ["left", "right"]) == "left")
        #expect(DisplayHostPolicy.key(preferring: "left", "right", in: ["right"]) == "right")
        #expect(DisplayHostPolicy.key(preferring: nil, "gone", in: ["right", "left"]) == "left")
    }

    struct Migration: Sendable {
        var connected = false
        var expanded = false
        var hovering = false
        var interacting = false
        let expected: DisplayHostMigrationInstruction
    }

    @Test(arguments: [
        Migration(connected: true, expanded: true, hovering: true, interacting: true, expected: .keepPresentation),
        Migration(expanded: true, hovering: true, expected: .collapse),
        Migration(expanded: true, expected: .restoreProgrammaticExpansion),
        Migration(expanded: true, interacting: true, expected: .endTransientInteractionAndCollapse),
        Migration(expected: .keepPresentation),
    ])
    func migrationWhenTheHostDisplayChanges(_ row: Migration) {
        #expect(DisplayHostMigrationPolicy.instruction(
            targetStillAvailable: row.connected, wasExpanded: row.expanded,
            wasHovering: row.hovering, hasTransientInteraction: row.interacting
        ) == row.expected)
    }
}

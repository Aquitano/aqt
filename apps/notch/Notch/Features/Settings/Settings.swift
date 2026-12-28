import Foundation
import KeyboardShortcuts
import NotchCore
import Observation

/// Each group is its own tracked property, so a view reading only `display` is not invalidated by an agent toggle.
@MainActor
@Observable
final class Settings {
    var general: Preferences.General {
        didSet { generalChanged() }
    }

    var notch: Preferences.Notch {
        didSet { persist() }
    }

    var display: Preferences.Display {
        didSet { persist() }
    }

    var hud: Preferences.HUD {
        didSet { persist() }
    }

    var media: Preferences.Media {
        didSet { persist() }
    }

    var tray: Preferences.Tray {
        didSet { persist() }
    }

    var widgets: Preferences.Widgets {
        didSet { persist() }
    }

    var agents: Preferences.Agents {
        didSet { persist() }
    }

    private(set) var launchesAtLogin = LoginItem.isEnabled

    @ObservationIgnored private let store: PreferencesStore
    @ObservationIgnored private let diagnostics: Diagnostics

    init(store: PreferencesStore, diagnostics: Diagnostics) {
        self.store = store
        self.diagnostics = diagnostics
        let legacyHotkey = store.legacyHotkey()
        let loaded = store.load()
        general = loaded.general
        notch = loaded.notch
        display = loaded.display
        hud = loaded.hud
        media = loaded.media
        tray = loaded.tray
        widgets = loaded.widgets
        agents = loaded.agents
        Haptics.isEnabled = general.hapticFeedback
        importLegacyHotkey(legacyHotkey)
    }

    private func persist() {
        var document = Preferences()
        document.general = general
        document.notch = notch
        document.display = display
        document.hud = hud
        document.media = media
        document.tray = tray
        document.widgets = widgets
        document.agents = agents
        store.save(document)
    }

    /// Runs once: saving the document drops the chord from it.
    private func importLegacyHotkey(_ legacy: LegacyHotkey?) {
        guard let legacy else { return }
        // Check before resolving .toggleNotch, whose initial value also creates
        // a stored entry. A retried document write must not replace a newer chord.
        if !KeyboardShortcuts.storedNames.contains(where: { $0.rawValue == "toggleNotch" }) {
            KeyboardShortcuts.setShortcut(
                KeyboardShortcuts.Shortcut(carbonKeyCode: legacy.keyCode, carbonModifiers: legacy.modifiers),
                for: .toggleNotch
            )
        }
        persist()
    }

    private func generalChanged() {
        Haptics.isEnabled = general.hapticFeedback
        persist()
    }

    func setLaunchAtLogin(_ enabled: Bool) {
        do {
            try LoginItem.setEnabled(enabled)
        } catch {
            diagnostics.report(source: "Launch at Login", error)
        }
        refreshLaunchAtLogin()
    }

    func refreshLaunchAtLogin() {
        launchesAtLogin = LoginItem.isEnabled
    }

    /// The tabs a user can open: the chosen layout without Agents while agent watching is off.
    var openableTabs: [NotchState.ExpandedTab] {
        notch.tabLayout.filter { $0 != .agents || agents.enabled }
    }

    var resolvedDefaultTab: NotchState.ExpandedTab {
        openableTabs.contains(notch.defaultTab) ? notch.defaultTab : .home
    }

    func isTabVisible(_ tab: NotchState.ExpandedTab) -> Bool {
        notch.tabLayout.contains(tab)
    }

    func setTab(_ tab: NotchState.ExpandedTab, visible: Bool) {
        guard tab != .home else { return }
        if visible {
            guard !notch.tabLayout.contains(tab) else { return }
            notch.tabLayout.append(tab)
        } else {
            notch.tabLayout.removeAll { $0 == tab }
            if notch.defaultTab == tab {
                notch.defaultTab = .home
            }
        }
    }

    /// Drives both the grid and the panel height.
    var hasInfoRowWidgets: Bool {
        notch.widgetLayout.contains { $0.row == .info }
    }

    func isWidgetEnabled(_ kind: WidgetKind) -> Bool {
        notch.widgetLayout.contains(kind)
    }

    func setWidget(_ kind: WidgetKind, enabled: Bool) {
        notch.widgetLayout = Self.applying(kind, enabled: enabled, to: notch.widgetLayout)
    }

    func moveWidget(_ kind: WidgetKind, by slots: Int) {
        notch.widgetLayout = Self.moving(kind, by: slots, in: notch.widgetLayout)
    }

    private static func applying(_ kind: WidgetKind, enabled: Bool, to layout: [WidgetKind]) -> [WidgetKind] {
        var layout = layout
        if enabled {
            if !layout.contains(kind) {
                layout.append(kind)
            }
        } else {
            layout.removeAll { $0 == kind }
        }
        return layout
    }

    private static func moving(_ kind: WidgetKind, by slots: Int, in layout: [WidgetKind]) -> [WidgetKind] {
        var row = layout.filter { $0.row == kind.row }
        guard let index = row.firstIndex(of: kind), slots != 0 else { return layout }
        let target = max(0, min(row.count - 1, index + slots))
        row.remove(at: index)
        row.insert(kind, at: target)
        let other = layout.filter { $0.row != kind.row }
        return kind.row == .status ? row + other : other + row
    }

    func widgetLayout(for displayKey: String) -> [WidgetKind] {
        overrideWidgetLayout(for: displayKey) ?? notch.widgetLayout
    }

    func hasInfoRowWidgets(for displayKey: String) -> Bool {
        widgetLayout(for: displayKey).contains { $0.row == .info }
    }

    func hasCustomWidgetLayout(for displayKey: String) -> Bool {
        display.profiles.first { $0.displayKey == displayKey }?.widgetLayout != nil
    }

    func setCustomWidgetLayout(_ custom: Bool, for displayKey: String) {
        var profile = displayProfile(for: displayKey)
        profile.widgetLayout = custom ? notch.widgetLayout.map(\.rawValue) : nil
        updateDisplayProfile(profile)
    }

    func setWidget(_ kind: WidgetKind, enabled: Bool, on displayKey: String) {
        if let override = overrideWidgetLayout(for: displayKey) {
            storeWidgetOverride(Self.applying(kind, enabled: enabled, to: override), for: displayKey)
        } else {
            setWidget(kind, enabled: enabled)
        }
    }

    func moveWidget(_ kind: WidgetKind, by slots: Int, on displayKey: String) {
        if let override = overrideWidgetLayout(for: displayKey) {
            storeWidgetOverride(Self.moving(kind, by: slots, in: override), for: displayKey)
        } else {
            moveWidget(kind, by: slots)
        }
    }

    func resolvedDefaultTab(for displayKey: String) -> NotchState.ExpandedTab {
        guard let raw = display.profiles.first(where: { $0.displayKey == displayKey })?.defaultTab,
              let tab = NotchState.ExpandedTab(rawValue: raw),
              openableTabs.contains(tab)
        else { return resolvedDefaultTab }
        return tab
    }

    private func overrideWidgetLayout(for displayKey: String) -> [WidgetKind]? {
        display.profiles.first { $0.displayKey == displayKey }?.widgetLayout?
            .compactMap(WidgetKind.init(rawValue:))
    }

    private func storeWidgetOverride(_ layout: [WidgetKind], for displayKey: String) {
        var profile = displayProfile(for: displayKey)
        profile.widgetLayout = layout.map(\.rawValue)
        updateDisplayProfile(profile)
    }

    func displayProfile(for displayKey: String) -> DisplayProfile {
        display.profiles.first(where: { $0.displayKey == displayKey })
            ?? .standard(for: displayKey)
    }

    func updateDisplayProfile(_ profile: DisplayProfile) {
        let profile = profile.normalized
        display.profiles.removeAll { $0.displayKey == profile.displayKey }
        display.profiles.append(profile)
    }

    /// Keeps the widget and tab overrides: the Settings button only promises size and position.
    func resetDisplayProfile(for displayKey: String) {
        guard let existing = display.profiles.first(where: { $0.displayKey == displayKey }) else { return }
        var profile = DisplayProfile.standard(for: displayKey)
        profile.widgetLayout = existing.widgetLayout
        profile.defaultTab = existing.defaultTab
        if profile == .standard(for: displayKey) {
            display.profiles.removeAll { $0.displayKey == displayKey }
        } else {
            updateDisplayProfile(profile)
        }
    }
}

import AppKit
import NotchCore
import SwiftUI

@MainActor
@Observable
final class AppEnvironment {
    let settings: Settings
    let notch: NotchCoordinator

    let imageCache: ImageCache
    let persistence: Persistence
    let diagnostics: Diagnostics

    /// Owned here, not by the HUD, so route changes are detected while the HUD is off.
    let audio: AudioHardware

    let activities: ActivityManager
    let media: MediaManager
    let audioVisualizer: AudioVisualizerManager
    let hud: HUDManager
    let tray: TrayManager
    let screenshots: ScreenshotMonitor
    let timer: TimerManager
    let agents: AgentManager

    let battery: BatteryManager
    let powerMode: PowerModeController
    let calendar: CalendarManager
    let weather: WeatherManager
    let bluetooth: BluetoothBatteryManager
    let focus: FocusManager
    let shortcuts: ShortcutsManager
    let note: NoteManager

    /// Set by the AppDelegate once the window exists. Weak to avoid a retain cycle.
    @ObservationIgnored weak var windowController: NotchWindowController?

    private(set) var renderingActive = true

    private var shareCoordinator: ShareCoordinator?

    init() {
        let diagnostics = Diagnostics()
        let persistence = Persistence(onFailure: { diagnostics.report(source: "Storage", $0) })
        let settings = Settings(
            store: PreferencesStore(persistence: persistence, diagnostics: diagnostics),
            diagnostics: diagnostics
        )
        let notch = NotchCoordinator()
        notch.defaultTab = { settings.resolvedDefaultTab(for: $0) }
        let imageCache = ImageCache()
        let activities = ActivityManager(notch: notch)
        let audio = AudioHardware()

        self.settings = settings
        self.notch = notch
        self.imageCache = imageCache
        self.persistence = persistence
        self.diagnostics = diagnostics
        self.audio = audio
        self.activities = activities

        self.media = MediaManager(activities: activities, imageCache: imageCache, settings: settings)
        self.audioVisualizer = AudioVisualizerManager()
        self.hud = HUDManager(settings: settings, audio: audio, diagnostics: diagnostics)
        let tray = TrayManager(
            persistence: persistence,
            imageCache: imageCache,
            settings: settings,
            activities: activities
        )
        self.tray = tray
        self.screenshots = ScreenshotMonitor(settings: settings, activities: activities, tray: tray)
        self.timer = TimerManager(activities: activities)
        self.agents = AgentManager(
            activities: activities,
            settings: settings,
            persistence: persistence,
            diagnostics: diagnostics
        )
        self.battery = BatteryManager(activities: activities, settings: settings)
        self.powerMode = PowerModeController(activities: activities)
        self.calendar = CalendarManager(activities: activities)
        self.weather = WeatherManager(settings: settings)
        self.bluetooth = BluetoothBatteryManager(activities: activities)
        self.focus = FocusManager(activities: activities)
        self.shortcuts = ShortcutsManager(activities: activities)
        self.note = NoteManager(persistence: persistence, diagnostics: diagnostics)
    }

    func start() {
        audio.onRouteChange = { [activities] name, symbol in
            MainActor.assumeIsolated {
                activities.publish(Activity(
                    kind: .audioRoute(name: name, symbol: symbol),
                    priority: .normal,
                    createdAt: Date(),
                    ttl: 3
                ))
            }
        }
        audio.start()

        media.start()
        hud.start()
        tray.start()
        screenshots.start()
        agents.start()
        battery.start()
        calendar.start()
        weather.start()
        bluetooth.start()
        focus.start()
    }

    func setRenderingActive(_ active: Bool) {
        guard renderingActive != active else { return }
        renderingActive = active
        if !active {
            audioVisualizer.setActive(false)
        }
    }

    /// The drop URLs die when the handler returns, so the bytes are copied into a staging folder first.
    @discardableResult
    func shareDrop(_ providers: [NSItemProvider]) -> Bool {
        guard !providers.isEmpty else { return false }
        let method = settings.tray.shareMethod
        tray.stageForShare(providers) { [weak self] items in
            self?.share(items: items, via: method)
        }
        return true
    }

    /// The view draws from this and the window controller hit-tests against it, so both must ask here.
    var compactContent: NotchLayout.CompactContent {
        let activity = activities.compactActivity
        return NotchLayout.compactContent(
            hasMedia: settings.media.compactNowPlaying && !media.track.isEmpty,
            agentCount: activity?.agentCount,
            activityLabel: activity.map { ActivityPresenter.compactLabel(for: $0.kind) },
            trayItemCount: tray.items.count
        )
    }

    func share(items: [Any], via method: ShareMethod) {
        guard !items.isEmpty else { return }
        // The share in flight owns the only ShareCoordinator. NSSharingService holds its delegate weakly, so
        // replacing it here would leave the overlay latched key-capable.
        guard shareCoordinator == nil else {
            Log.tray.notice("Share already presenting; ignoring reentrant request")
            return
        }
        let coordinator = ShareCoordinator { [weak self] in
            self?.windowController?.endKeyInteraction(.shareSheet)
            self?.tray.clearShareStaging()
            // Release after the delegate callback unwinds.
            DispatchQueue.main.async { self?.shareCoordinator = nil }
        }
        shareCoordinator = coordinator

        windowController?.beginKeyInteraction(.shareSheet) {
            switch method {
            case .airdrop:
                guard let service = NSSharingService(named: .sendViaAirDrop),
                      service.canPerform(withItems: items)
                else {
                    Log.tray.error("AirDrop is unavailable for these items")
                    coordinator.finish()
                    return
                }
                service.delegate = coordinator
                service.perform(withItems: items)
            case .blip:
                guard let view = self.windowController?.panelContentView else {
                    Log.tray.error("Share picker has no anchor view")
                    coordinator.finish()
                    return
                }
                coordinator.presentPicker(items: items, matching: method.serviceMatch, in: view)
            }
        }
    }
}

@MainActor
private final class ShareCoordinator: NSObject, NSSharingServiceDelegate,
    @preconcurrency NSSharingServicePickerDelegate
{
    private let onFinish: () -> Void
    private var picker: NSSharingServicePicker?
    private var serviceMatch: String?
    private var didFinish = false
    init(onFinish: @escaping () -> Void) {
        self.onFinish = onFinish
    }

    func presentPicker(items: [Any], matching serviceMatch: String, in view: NSView) {
        self.serviceMatch = serviceMatch
        let picker = NSSharingServicePicker(items: items)
        picker.delegate = self
        self.picker = picker
        picker.show(relativeTo: view.bounds, of: view, preferredEdge: .minY)
    }

    func sharingServicePicker(
        _: NSSharingServicePicker,
        sharingServicesForItems _: [Any],
        proposedSharingServices proposedServices: [NSSharingService]
    ) -> [NSSharingService] {
        guard let serviceMatch else { return proposedServices }
        return proposedServices.filter { $0.title.localizedCaseInsensitiveContains(serviceMatch) }
    }

    func sharingServicePicker(
        _: NSSharingServicePicker,
        delegateFor _: NSSharingService
    ) -> (any NSSharingServiceDelegate)? {
        self
    }

    func sharingServicePicker(
        _: NSSharingServicePicker,
        didChoose sharingService: NSSharingService?
    ) {
        if sharingService == nil {
            finish()
        }
    }

    func sharingService(_: NSSharingService, didShareItems _: [Any]) {
        finish()
    }

    func sharingService(_: NSSharingService, didFailToShareItems _: [Any], error _: Error) {
        finish()
    }

    func finish() {
        guard !didFinish else { return }
        didFinish = true
        picker = nil
        onFinish()
    }
}

extension View {
    /// The Settings and onboarding windows have no `NotchState`.
    @MainActor
    func injectNotchEnvironment(_ env: AppEnvironment, state: NotchState? = nil) -> some View {
        self
            .environment(env)
            .environment(env.settings)
            .environment(env.diagnostics)
            .environment(state)
            .environment(env.activities)
            .environment(env.media)
            .environment(env.audioVisualizer)
            .environment(env.hud)
            .environment(env.tray)
            .environment(env.screenshots)
            .environment(env.timer)
            .environment(env.agents)
            .environment(env.battery)
            .environment(env.powerMode)
            .environment(env.calendar)
            .environment(env.weather)
            .environment(env.bluetooth)
            .environment(env.focus)
            .environment(env.shortcuts)
            .environment(env.note)
    }
}

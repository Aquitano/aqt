import NotchCore
import SwiftUI

@MainActor
@Observable
final class MediaManager {
    private(set) var track: NowPlayingTrack = .empty
    private(set) var artwork: NSImage?

    /// Settings shows this because the toggle alone cannot tell that the adapter fell back.
    enum AdapterState: Equatable {
        case notRequested
        case starting
        case active
        /// The bundled artifacts were not found.
        case missing
        case unavailable(String)
    }

    private(set) var adapterState: AdapterState = .notRequested

    private(set) var lastUpdate = Date()

    private let activities: ActivityManager
    private let imageCache: ImageCache
    private let settings: Settings

    private var controller: MediaControlling?
    private var settingsObserver: Task<Void, Never>?

    init(activities: ActivityManager, imageCache: ImageCache, settings: Settings) {
        self.activities = activities
        self.imageCache = imageCache
        self.settings = settings
    }

    func start() {
        settingsObserver = watch({ [settings] in settings.media.compactNowPlaying }) { [weak self] enabled in
            guard let self else { return }
            self.syncNowPlayingActivity(active: enabled && !self.track.isEmpty)
        }

        // Start on the always-available scripting controller so launch never blocks
        // on the adapter's synchronous perl probe (hundreds of ms). If the adapter is
        // enabled and its probe passes off-main, upgrade to it in place.
        let controller: MediaControlling = ScriptingMediaController()
        wire(controller)
        controller.start()
        self.controller = controller
        Log.media.info("Media controller: \(String(describing: type(of: controller)))")

        if settings.media.systemWideAdapter {
            guard let adapter = AdapterMediaController() else {
                adapterState = .missing
                return
            }
            adapterState = .starting
            Task.detached(priority: .userInitiated) {
                let probe = adapter.probe()
                await MainActor.run { [weak self] in
                    guard let self else { return }
                    switch probe {
                    case .available:
                        self.upgradeToAdapter(adapter)
                    case let .unavailable(reason):
                        self.adapterState = .unavailable("\(reason) Using per-app control instead.")
                        Log.media.notice("mediaremote-adapter self-test failed; staying on scripting")
                    }
                }
            }
        }
    }

    private func upgradeToAdapter(_ adapter: AdapterMediaController) {
        controller?.stop()
        wire(adapter)
        controller = adapter
        adapter.start()
        // start() may synchronously report a launch failure and install the
        // scripting fallback. Do not overwrite that failure state with active.
        guard controller === adapter else { return }
        adapterState = .active
        Log.media.info("Media controller upgraded to system-wide adapter")
    }

    private func wire(_ controller: MediaControlling) {
        controller.onUpdate = { [weak self] track in self?.apply(track) }
        controller.onArtwork = { [weak self] data in self?.applyArtwork(data) }
        if let adapter = controller as? AdapterMediaController {
            adapter.onStreamEnded = { [weak self] in self?.fallBackToScripting() }
        }
    }

    /// The adapter's perl process died; without this, playback control freezes on the last track.
    private func fallBackToScripting() {
        guard controller is AdapterMediaController else { return }
        controller?.stop()
        let scripting = ScriptingMediaController()
        wire(scripting)
        scripting.start()
        controller = scripting
        adapterState = .unavailable("The adapter stopped; using per-app control instead.")
        Log.media.notice("Media adapter stream died; fell back to scripting")
    }

    func send(_ command: MediaCommand) {
        controller?.send(command)
    }

    func position(asOf date: Date = Date()) -> TimeInterval {
        track.position(asOf: date, lastUpdate: lastUpdate)
    }

    /// Publishing rather than inserting surfaces the pill when playback starts while the notch is hidden.
    private func syncNowPlayingActivity(active: Bool) {
        if active {
            guard !activities.contains(channel: .nowPlaying) else { return }
            activities.publish(Activity(kind: .nowPlaying, priority: .ambient, createdAt: Date()))
        } else {
            activities.remove(channel: .nowPlaying)
        }
    }

    private func apply(_ newTrack: NowPlayingTrack) {
        let identityChanged = newTrack.identity != track.identity
        track = newTrack
        lastUpdate = Date()
        syncNowPlayingActivity(active: settings.media.compactNowPlaying && !newTrack.isEmpty)
        if newTrack.isEmpty || identityChanged {
            artwork = nil
        }
    }

    private func applyArtwork(_ data: Data?) {
        guard let data, !data.isEmpty else {
            artwork = nil
            return
        }
        let identity = track.identity
        let cache = imageCache
        Task.detached(priority: .utility) {
            let image = cache.makeArtwork(from: data, key: identity, maxDimension: 180)
            await MainActor.run { [weak self] in
                guard let self, self.track.identity == identity else { return }
                self.artwork = image
            }
        }
    }
}

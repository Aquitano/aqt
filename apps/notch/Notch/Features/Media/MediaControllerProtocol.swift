import Foundation
import NotchCore

@MainActor
protocol MediaControlling: AnyObject {
    var onUpdate: ((NowPlayingTrack) -> Void)? { get set }
    /// Push raw artwork bytes for the current track, or nil to clear.
    var onArtwork: ((Data?) -> Void)? { get set }

    func start()
    func stop()

    func send(_ command: MediaCommand)
}

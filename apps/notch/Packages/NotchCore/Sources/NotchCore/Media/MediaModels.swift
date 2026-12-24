import Foundation

package struct NowPlayingTrack: Equatable {
    package var title: String
    package var artist: String
    package var album: String
    package var duration: TimeInterval // seconds; 0 if unknown
    package var elapsed: TimeInterval // seconds at `timestamp`
    package var isPlaying: Bool

    package init(
        title: String,
        artist: String,
        album: String,
        duration: TimeInterval,
        elapsed: TimeInterval,
        isPlaying: Bool
    ) {
        self.title = title
        self.artist = artist
        self.album = album
        self.duration = duration
        self.elapsed = elapsed
        self.isPlaying = isPlaying
    }

    package var identity: String {
        "\(title)\u{1F}\(artist)\u{1F}\(album)"
    }

    package static let empty = NowPlayingTrack(
        title: "", artist: "", album: "",
        duration: 0, elapsed: 0, isPlaying: false
    )

    package var isEmpty: Bool {
        title.isEmpty && artist.isEmpty
    }

    package func position(asOf reference: Date, lastUpdate: Date) -> TimeInterval {
        let base = isPlaying ? elapsed + reference.timeIntervalSince(lastUpdate) : elapsed
        let floored = max(0, base)
        // 0 means unknown, as for live streams, so only cap when the duration is known.
        return duration > 0 ? min(floored, duration) : floored
    }
}

package enum MediaCommand: Equatable {
    case playPause
    case next
    case previous
    case seek(TimeInterval)
    case toggleShuffle
    case toggleRepeat
}

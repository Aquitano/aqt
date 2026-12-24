import Foundation

package enum TrayCollectionDeletionPolicy: Equatable, Sendable {
    case moveItemsToShelf
    case deleteItems
}

package struct TrayExpiryPresentation: Equatable, Sendable {
    package var label: String
    package var fractionRemaining: Double
    package var isUrgent: Bool

    package static func make(for item: TrayItem, now: Date, lifetimeDays: Int) -> Self? {
        guard !item.isPinned, let expiry = item.expiresAt else { return nil }
        let remaining = expiry.timeIntervalSince(now)
        let day: TimeInterval = 86400
        let label: String = if remaining <= 0 {
            item.cleanupError == true ? "cleanup retry" : "expired"
        } else if remaining < day {
            "expires today"
        } else {
            "\(Int(ceil(remaining / day)))d left"
        }
        let lifetime = max(Double(max(lifetimeDays, 1)) * day, 1)
        return Self(
            label: label,
            fractionRemaining: min(max(remaining / lifetime, 0), 1),
            isUrgent: remaining < day
        )
    }
}

package enum TrayExpiryPolicy {
    package static func deadline(addedAt: Date, days: Int) -> Date? {
        days > 0 ? addedAt.addingTimeInterval(Double(days) * 86400) : nil
    }

    package static func nearestDeadline(in items: [TrayItem], after now: Date) -> Date? {
        items.lazy.filter { !$0.isPinned }.compactMap(\.expiresAt)
            .filter { $0 > now }.min()
    }

    package static func applying(days: Int, to items: [TrayItem]) -> [TrayItem] {
        items.map { item in
            guard !item.isPinned else { return item }
            var copy = item
            copy.expiresAt = deadline(addedAt: item.addedAt, days: days)
            copy.cleanupError = nil
            return copy
        }
    }
}

package struct TrayMoveSourceDescriptor: Equatable, Sendable {
    package var isFileURL: Bool
    package var isWritable: Bool
    package var volumeIsReadOnly: Bool
    package var isUbiquitous: Bool
    package var isDownloaded: Bool

    package init(isFileURL: Bool, isWritable: Bool, volumeIsReadOnly: Bool, isUbiquitous: Bool, isDownloaded: Bool) {
        self.isFileURL = isFileURL
        self.isWritable = isWritable
        self.volumeIsReadOnly = volumeIsReadOnly
        self.isUbiquitous = isUbiquitous
        self.isDownloaded = isDownloaded
    }
}

package enum TrayMoveEligibility: Equatable, Sendable {
    case eligible
    case copyOnly

    package static func evaluate(_ source: TrayMoveSourceDescriptor) -> Self {
        guard source.isFileURL, source.isWritable, !source.volumeIsReadOnly,
              !source.isUbiquitous || source.isDownloaded else { return .copyOnly }
        return .eligible
    }
}

import Foundation

/// One repair per minute, because a sync rewrites the file several times in a row. A hard stop after three in an
/// hour: the other tool owns the file then.
package enum HookRestorePolicy {
    package enum Decision: Equatable {
        case restore
        case holdOff
        case stopAutoRestoring
    }

    package static let minimumInterval: TimeInterval = 60
    package static let burstWindow: TimeInterval = 3600
    package static let burstLimit = 3

    package static func decide(now: Date, restores: [Date]) -> Decision {
        if restores.filter({ now.timeIntervalSince($0) < burstWindow }).count >= burstLimit {
            return .stopAutoRestoring
        }
        if let last = restores.max(), now.timeIntervalSince(last) < minimumInterval {
            return .holdOff
        }
        return .restore
    }

    /// Only the newest `burstLimit` timestamps can affect either rule.
    package static func record(_ now: Date, in restores: [Date]) -> [Date] {
        Array((restores + [now]).suffix(burstLimit))
    }
}

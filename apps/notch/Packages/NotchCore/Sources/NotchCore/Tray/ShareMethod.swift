import Foundation

package enum ShareMethod: String, CaseIterable, Identifiable, Codable {
    case airdrop
    case blip

    package var id: String {
        rawValue
    }

    package var title: String {
        switch self {
        case .airdrop: "AirDrop"
        case .blip: "Blip"
        }
    }

    package var actionTitle: String {
        switch self {
        case .airdrop: "AirDrop"
        case .blip: "Send with Blip"
        }
    }

    package var symbol: String {
        switch self {
        case .airdrop: "airdrop"
        case .blip: "paperplane.fill"
        }
    }

    /// Substring used to locate the service in `NSSharingService.sharingServices`.
    /// AirDrop has a named constant and skips this.
    package var serviceMatch: String {
        "blip"
    }
}

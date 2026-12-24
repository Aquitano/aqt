import Foundation
import UniformTypeIdentifiers

package enum TrayRepresentationKind: String, Equatable, Sendable {
    case fileURLs
    case image
    case webURL
    case plainText
}

package enum TrayDropCapabilities {
    package static let internalItemIDsType = "com.aquitano.notch.tray-item-ids"
    package static let acceptedTypes: [UTType] = [
        .fileURL, .image, .url, .plainText, .utf8PlainText,
    ]

    /// The richest representation on offer: a file beats an image, which beats a link, which beats text.
    package static func preferred(in identifiers: [String]) -> (kind: TrayRepresentationKind, identifier: String)? {
        let order: [(TrayRepresentationKind, UTType)] = [
            (.fileURLs, .fileURL), (.image, .image), (.webURL, .url), (.plainText, .plainText),
        ]
        for (kind, type) in order {
            if let identifier = identifiers.first(where: { UTType($0)?.conforms(to: type) == true }) {
                return (kind, identifier)
            }
        }
        return nil
    }
}

package enum TrayFileNamePolicy {
    package static func validated(_ proposed: String) -> String? {
        let name = proposed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name != ".", name != "..",
              !name.contains("/"), !name.contains(":"),
              !name.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
        else { return nil }
        return name
    }

    package static func availableName(_ proposed: String, existing: Set<String>) -> String? {
        guard let valid = validated(proposed) else { return nil }
        func folded(_ name: String) -> String {
            name.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
        }
        let taken = Set(existing.map(folded))
        if !taken.contains(folded(valid)) {
            return valid
        }

        let url = URL(fileURLWithPath: valid)
        let ext = url.pathExtension
        let stem = url.deletingPathExtension().lastPathComponent
        for index in 2 ... 9999 {
            let candidate = ext.isEmpty ? "\(stem) \(index)" : "\(stem) \(index).\(ext)"
            if !taken.contains(folded(candidate)) {
                return candidate
            }
        }
        return nil
    }
}

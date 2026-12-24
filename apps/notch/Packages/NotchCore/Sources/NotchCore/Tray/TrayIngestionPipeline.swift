import Foundation
import UniformTypeIdentifiers

package enum TrayIngestionInput: Sendable {
    case file(URL, typeIdentifier: String)
    case bytes(
        Data,
        kind: TrayItemKind,
        displayName: String,
        typeIdentifier: String,
        sourceURL: String? = nil,
        text: String? = nil
    )
}

package struct TrayIngestionContext: Sendable {
    package let collectionID: UUID
    package let expiresAt: Date?
    package let addedAt: Date

    package init(collectionID: UUID, expiresAt: Date? = nil, addedAt: Date) {
        self.collectionID = collectionID
        self.expiresAt = expiresAt
        self.addedAt = addedAt
    }
}

package enum TrayIngestionError: Error, Equatable {
    case invalidName
    case materializationFailed
}

/// The only writer for durable tray payloads.
package struct TrayIngestionPipeline: Sendable {
    package let storageRoot: URL

    package init(storageRoot: URL) {
        self.storageRoot = storageRoot
    }

    package func materialize(
        _ input: TrayIngestionInput,
        context: TrayIngestionContext
    ) throws -> TrayItem {
        switch input {
        case let .file(source, typeIdentifier):
            try store(
                name: source.lastPathComponent, kind: Self.fileKind(typeIdentifier),
                typeIdentifier: typeIdentifier, context: context,
                write: { try FileManager.default.copyItem(at: source, to: $0) }
            )
        case let .bytes(data, kind, displayName, typeIdentifier, sourceURL, text):
            try store(
                name: displayName, kind: kind, typeIdentifier: typeIdentifier,
                sourceURL: sourceURL, text: text, context: context,
                write: { try data.write(to: $0, options: .atomic) }
            )
        }
    }

    /// If anything fails after the move, the source is restored before the managed folder is removed.
    package func materializeMovingFile(
        _ source: URL,
        typeIdentifier: String,
        context: TrayIngestionContext
    ) throws -> TrayItem {
        try store(
            name: source.lastPathComponent, kind: Self.fileKind(typeIdentifier),
            typeIdentifier: typeIdentifier, context: context,
            write: { try FileManager.default.moveItem(at: source, to: $0) },
            undo: { try? FileManager.default.moveItem(at: $0, to: source) }
        )
    }

    private func store(
        name proposedName: String,
        kind: TrayItemKind,
        typeIdentifier: String,
        sourceURL: String? = nil,
        text: String? = nil,
        context: TrayIngestionContext,
        write: (URL) throws -> Void,
        undo: (URL) -> Void = { _ in }
    ) throws -> TrayItem {
        let name = try Self.validatedName(proposedName)
        let id = UUID()
        let folder = storageRoot.appendingPathComponent(id.uuidString, isDirectory: true)
        let destination = folder.appendingPathComponent(name)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try write(destination)
            let size: Int64
            do {
                size = try Self.byteSize(of: destination)
            } catch {
                undo(destination)
                throw error
            }
            return TrayItem(
                id: id, kind: kind, displayName: name,
                relativePath: "\(id.uuidString)/\(name)",
                text: text, sourceURL: sourceURL,
                typeIdentifier: typeIdentifier, byteSize: size,
                addedAt: context.addedAt, expiresAt: context.expiresAt,
                collectionID: context.collectionID,
                isPinned: context.expiresAt == nil
            )
        } catch {
            try? FileManager.default.removeItem(at: folder)
            throw TrayIngestionError.materializationFailed
        }
    }

    private static func fileKind(_ typeIdentifier: String) -> TrayItemKind {
        UTType(typeIdentifier)?.conforms(to: .image) == true ? .image : .file
    }

    private static func validatedName(_ proposed: String) throws -> String {
        let name = proposed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name != ".", name != "..",
              !name.contains("/"), !name.contains(":")
        else {
            throw TrayIngestionError.invalidName
        }
        return name
    }

    private static func byteSize(of url: URL) throws -> Int64 {
        let values = try url.resourceValues(forKeys: [.fileSizeKey, .isDirectoryKey])
        if values.isDirectory != true {
            return Int64(values.fileSize ?? 0)
        }
        guard let enumerator = FileManager.default.enumerator(
            at: url, includingPropertiesForKeys: [.fileSizeKey]
        ) else { return 0 }
        var total: Int64 = 0
        for case let child as URL in enumerator {
            total += Int64((try? child.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
        }
        return total
    }
}

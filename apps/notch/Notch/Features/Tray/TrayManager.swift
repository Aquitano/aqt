import AppKit
import NotchCore
import QuickLookThumbnailing
import SwiftUI
import UniformTypeIdentifiers

/// Drag URLs are short-lived, so dropped bytes are copied into app storage immediately.
@MainActor
@Observable
final class TrayManager {
    private(set) var items: [TrayItem] = []
    private(set) var collections: [TrayCollection] = [.shelf]
    private(set) var activeCollectionID = TrayCollection.shelfID
    private(set) var loadIssue: String?
    let quickLook = TrayQuickLookController()

    let storageRoot: URL
    /// Temp copies for share-on-drop, kept out of the shelf and wiped each launch.
    let shareStagingRoot: URL
    private let persistence: Persistence
    private let imageCache: ImageCache
    private let settings: Settings
    private unowned let activities: ActivityManager
    private let storeFile = "tray.json"
    private let legacyBackupFile = "tray.v1.backup.json"
    private let corruptBackupFile = "tray.corrupt.backup.json"
    private let ingestionPipeline: TrayIngestionPipeline
    private var pruneTasks: [Task<Void, Never>] = []
    /// Bumped when a thumbnail finishes decoding so views reading `thumbnail(for:)`
    /// re-render; the image cache itself is not observable.
    private var thumbnailGeneration = 0
    private var expiryTask: Task<Void, Never>?

    var activeItems: [TrayItem] {
        items.filter { $0.collectionID == activeCollectionID }
    }

    var activeCollection: TrayCollection {
        collections.first(where: { $0.id == activeCollectionID }) ?? .shelf
    }

    init(persistence: Persistence, imageCache: ImageCache, settings: Settings, activities: ActivityManager) {
        self.persistence = persistence
        self.imageCache = imageCache
        self.settings = settings
        self.activities = activities
        self.storageRoot = persistence.directory(named: "CopiedItems")
        self.shareStagingRoot = persistence.directory(named: "ShareStaging")
        self.ingestionPipeline = TrayIngestionPipeline(storageRoot: self.storageRoot)
        loadStore()
        if let savedID = UUID(uuidString: settings.tray.lastCollectionID),
           collections.contains(where: { $0.id == savedID })
        {
            activeCollectionID = savedID
        }
    }

    private func loadStore() {
        guard let data = try? persistence.loadData(from: storeFile) else { return }
        let root = storageRoot
        let isReadable: (String) -> Bool = {
            FileManager.default.isReadableFile(atPath: root.appendingPathComponent($0).path)
        }
        if let store = try? persistence.decode(TrayStore.self, from: data, file: storeFile),
           store.schemaVersion == TrayStore.currentSchemaVersion
        {
            let result = TrayStoreValidation.visibleStore(store, fileExists: isReadable)
            show(result)
            // A complete v2 store proves the migration survived one clean launch, so its backup may go.
            if result.quarantinedItemCount == 0 {
                persistence.removeFile(named: legacyBackupFile)
            }
        } else if let legacy = try? persistence.decode([LegacyDropItem].self, from: data, file: storeFile) {
            let result = TrayStoreMigration.migrate(legacy, ttlDays: settings.tray.ttlDays, fileExists: isReadable)
            do {
                try persistence.writeBackupIfMissing(data, to: legacyBackupFile)
                try persistence.saveSynchronously(result.store, to: storeFile)
                show(result)
            } catch {
                loadIssue = "The existing tray could not be migrated safely: \(error.localizedDescription)"
            }
        } else {
            try? persistence.writeBackupIfMissing(data, to: corruptBackupFile)
            loadIssue = "The tray index is unreadable; stored files were left untouched."
        }
    }

    private func show(_ result: TrayMigrationResult) {
        collections = result.store.collections
        items = result.store.items
        if result.quarantinedItemCount > 0 {
            loadIssue = "\(result.quarantinedItemCount) missing tray item(s) were hidden."
        }
    }

    private func warn(_ title: String, _ message: String) {
        activities.peek(title: title, message: message, symbol: "exclamationmark.triangle.fill", tint: .warning)
    }

    func start() {
        pruneExpired()
        clearShareStaging()
        preloadThumbnails()
        if let loadIssue {
            warn("Tray needs attention", loadIssue)
        }

        for name in [NSApplication.didBecomeActiveNotification, .NSCalendarDayChanged] {
            pruneTasks.append(Task { @MainActor [weak self] in
                for await _ in NotificationCenter.default.notifications(named: name) {
                    self?.pruneExpired()
                }
            })
        }
        scheduleNearestExpiry()
    }

    /// Returns immediately (correct drop animation); ingestion continues async.
    func handleDrop(
        _ providers: [NSItemProvider],
        moveOriginalURLs: [URL] = []
    ) -> Bool {
        if settings.tray.moveEnabled, !moveOriginalURLs.isEmpty {
            return moveOriginalFiles(moveOriginalURLs, collectionID: activeCollectionID)
        }
        guard !providers.isEmpty else { return false }
        let batch = ProviderBatch<TrayItem>()
        for provider in providers {
            ingest(provider, finish: batch.expect())
        }
        batch.notify { [weak self] in self?.add($0, failedCount: $1) }
        return true
    }

    private func ingest(_ provider: NSItemProvider, finish: @escaping @Sendable (TrayItem?) -> Void) {
        guard let (kind, type) = TrayDropCapabilities.preferred(in: provider.registeredTypeIdentifiers) else {
            return finish(nil)
        }
        let pipeline = ingestionPipeline
        let context = ingestionContext(collectionID: activeCollectionID)
        let store: @Sendable (TrayIngestionInput?) -> Void = { input in
            finish(input.flatMap { try? pipeline.materialize($0, context: context) })
        }
        switch kind {
        case .fileURLs:
            // The file is gone once this handler returns, so it is stored inside it.
            provider.loadFileRepresentation(forTypeIdentifier: type) { url, _ in store(url.map(Self.fileInput)) }
        case .image:
            provider.loadDataRepresentation(forTypeIdentifier: type) { data, _ in
                let name = "Dropped Image.\(UTType(type)?.preferredFilenameExtension ?? "img")"
                store(data.map { .bytes($0, kind: .image, displayName: name, typeIdentifier: type) })
            }
        case .webURL:
            provider.loadItem(forTypeIdentifier: type, options: nil) { value, _ in
                store(Self.webURL(from: value).flatMap(Self.linkInput))
            }
        case .plainText:
            provider.loadItem(forTypeIdentifier: type, options: nil) { value, _ in
                store(Self.plainText(from: value).flatMap { Self.textInput($0, name: "Dropped Text.txt") })
            }
        }
    }

    private nonisolated static func fileInput(_ url: URL) -> TrayIngestionInput {
        .file(url, typeIdentifier: inferredTypeIdentifier(for: url))
    }

    private nonisolated static func linkInput(_ url: URL) -> TrayIngestionInput? {
        guard let data = try? PropertyListSerialization.data(
            fromPropertyList: ["URL": url.absoluteString], format: .xml, options: 0
        ) else { return nil }
        let host = url.host ?? ""
        return .bytes(
            data, kind: .url, displayName: (host.isEmpty ? "Link" : host) + ".webloc",
            typeIdentifier: UTType.internetLocation.identifier,
            sourceURL: url.absoluteString, text: url.absoluteString
        )
    }

    private nonisolated static func textInput(_ text: String, name: String) -> TrayIngestionInput? {
        text.isEmpty ? nil : .bytes(
            Data(text.utf8), kind: .text, displayName: name,
            typeIdentifier: UTType.plainText.identifier, text: text
        )
    }

    func ingest(
        _ inputs: [TrayIngestionInput],
        collectionID: UUID? = nil
    ) {
        guard !inputs.isEmpty else { return }
        let pipeline = ingestionPipeline
        let context = ingestionContext(collectionID: collectionID ?? activeCollectionID)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            var failed = 0
            let results = inputs.compactMap { input -> TrayItem? in
                guard let item = try? pipeline.materialize(input, context: context) else {
                    failed += 1
                    return nil
                }
                return item
            }
            Task { @MainActor [weak self] in
                self?.add(results, failedCount: failed)
            }
        }
    }

    private static func clipboardFiles() -> [URL] {
        NSPasteboard.general.readObjects(
            forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]
        ) as? [URL] ?? []
    }

    func clipboardRequiresConfirmation() -> Bool {
        let pasteboard = NSPasteboard.general
        guard let (kind, type) = TrayDropCapabilities.preferred(in: pasteboard.types?.map(\.rawValue) ?? [])
        else { return false }
        if kind == .fileURLs {
            return Self.clipboardFiles().count > 20
        }
        return pasteboard.data(forType: .init(type))?.count ?? 0 > 50_000_000
    }

    func pasteFromClipboard() {
        let pasteboard = NSPasteboard.general
        switch TrayDropCapabilities.preferred(in: pasteboard.types?.map(\.rawValue) ?? [])?.kind {
        case .fileURLs:
            var seen = Set<String>()
            ingest(Self.clipboardFiles().filter { seen.insert($0.standardizedFileURL.path).inserted }
                .map(Self.fileInput))
        case .image:
            guard let data = NSImage(pasteboard: pasteboard).flatMap(Self.pngData) else { return }
            ingest([.bytes(
                data, kind: .image, displayName: "Clipboard Image.png",
                typeIdentifier: UTType.png.identifier
            )])
        case .webURL:
            let url = pasteboard.string(forType: .URL).flatMap { URL(string: $0) }
            ingest(url.flatMap(Self.linkInput).map { [$0] } ?? [])
        case .plainText:
            let text = pasteboard.string(forType: .string) ?? ""
            ingest(Self.textInput(text, name: "Clipboard Text.txt").map { [$0] } ?? [])
        case nil:
            activities.peek(
                title: "Nothing to Paste", message: "No supported tray content",
                symbol: "doc.on.clipboard", tint: .warning
            )
        }
    }

    private func add(_ newItems: [TrayItem], failedCount: Int = 0) {
        guard !newItems.isEmpty else {
            if failedCount > 0 {
                warn("Couldn’t Add Items", "\(failedCount) failed")
            }
            return
        }
        items.insert(contentsOf: newItems, at: 0)
        persist()
        scheduleNearestExpiry()
        var message = newItems.count == 1
            ? newItems[0].displayName
            : "\(newItems.count) items"
        if failedCount > 0 {
            message += " · \(failedCount) failed"
        }
        let destinationName = collections.first(where: {
            $0.id == newItems[0].collectionID
        })?.name ?? "Shelf"
        activities.peek(
            title: "Added to \(destinationName)", message: message,
            symbol: "tray.and.arrow.down.fill", tint: .success
        )
        for item in newItems {
            Self.makeThumbnail(for: item, root: storageRoot) { [weak self] image in
                Task { @MainActor in
                    guard let self else { return }
                    if let image {
                        self.imageCache.store(image, forKey: self.thumbnailKey(for: item))
                    }
                    self.thumbnailGeneration += 1
                }
            }
        }
    }

    /// The drop URLs are gone once the handler returns.
    func stageForShare(_ providers: [NSItemProvider], completion: @escaping @MainActor ([Any]) -> Void) {
        let batch = ProviderBatch<Any>()
        for provider in providers {
            guard let (kind, type) = TrayDropCapabilities.preferred(in: provider.registeredTypeIdentifiers)
            else { continue }
            let finish = batch.expect()
            switch kind {
            case .fileURLs, .image:
                provider.loadFileRepresentation(forTypeIdentifier: type) { [root = shareStagingRoot] url, _ in
                    finish(url.flatMap { Self.stageCopy($0, root: root) })
                }
            case .webURL:
                provider.loadItem(forTypeIdentifier: type, options: nil) { value, _ in
                    finish(Self.webURL(from: value))
                }
            case .plainText:
                provider.loadItem(forTypeIdentifier: type, options: nil) { value, _ in
                    finish(Self.plainText(from: value))
                }
            }
        }
        batch.notify { items, _ in completion(items) }
    }

    func selectCollection(_ id: UUID) {
        guard collections.contains(where: { $0.id == id }) else { return }
        activeCollectionID = id
        settings.tray.lastCollectionID = id.uuidString
    }

    private func isNameTaken(_ name: String, except id: UUID? = nil) -> Bool {
        collections.contains {
            $0.id != id
                && $0.name.compare(name, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame
        }
    }

    @discardableResult
    func createCollection(named proposedName: String, expiryDays: Int? = nil) -> Bool {
        guard let name = TrayFileNamePolicy.validated(proposedName),
              !isNameTaken(name) else { return false }
        let collection = TrayCollection(
            id: UUID(), name: name, createdAt: Date(),
            expiryDaysOverride: expiryDays, sortOrder: collections.count
        )
        collections.append(collection)
        persist()
        selectCollection(collection.id)
        return true
    }

    @discardableResult
    func renameCollection(_ id: UUID, to proposedName: String) -> Bool {
        guard id != TrayCollection.shelfID,
              let name = TrayFileNamePolicy.validated(proposedName),
              let index = collections.firstIndex(where: { $0.id == id }),
              !isNameTaken(name, except: id) else { return false }
        collections[index].name = name
        persist()
        return true
    }

    func reorderCollection(_ id: UUID, by offset: Int) {
        guard id != TrayCollection.shelfID,
              let current = collections.firstIndex(where: { $0.id == id }) else { return }
        let destination = min(max(current + offset, 1), collections.count - 1)
        guard destination != current else { return }
        let moved = collections.remove(at: current)
        collections.insert(moved, at: destination)
        renumberCollections()
        persist()
    }

    private func renumberCollections() {
        for index in collections.indices {
            collections[index].sortOrder = index
        }
    }

    func setCollectionExpiry(_ id: UUID, days: Int?) {
        guard let index = collections.firstIndex(where: { $0.id == id }) else { return }
        collections[index].expiryDaysOverride = days
        persist()
    }

    func deleteCollection(_ id: UUID, policy: TrayCollectionDeletionPolicy) {
        guard id != TrayCollection.shelfID,
              collections.contains(where: { $0.id == id }) else { return }
        let affected = items.filter { $0.collectionID == id }
        if policy == .moveItemsToShelf {
            let ids = Set(affected.map(\.id))
            quickLook.closeIfContains(ids)
            update(ids) { $0.collectionID = TrayCollection.shelfID }
            dropCollection(id)
            persist()
            return
        }
        delete(affected) { [weak self] failed in
            guard let self else { return }
            self.update(failed) { $0.collectionID = TrayCollection.shelfID }
            self.dropCollection(id)
            if !failed.isEmpty {
                self.warn("Cleanup Incomplete", "\(failed.count) item(s) moved to Shelf for retry")
            }
        }
    }

    private func dropCollection(_ id: UUID) {
        collections.removeAll { $0.id == id }
        renumberCollections()
        if activeCollectionID == id {
            selectCollection(TrayCollection.shelfID)
        }
    }

    private func update(_ ids: Set<UUID>, _ change: (inout TrayItem) -> Void) {
        for index in items.indices where ids.contains(items[index].id) {
            change(&items[index])
        }
    }

    private func edit(_ selected: [TrayItem], _ change: (inout TrayItem) -> Void) {
        guard !selected.isEmpty else { return }
        update(Set(selected.map(\.id)), change)
        persist()
        scheduleNearestExpiry()
    }

    func move(_ selected: [TrayItem], to collectionID: UUID) {
        guard collections.contains(where: { $0.id == collectionID }) else { return }
        quickLook.closeIfContains(Set(selected.map(\.id)))
        edit(selected) { $0.collectionID = collectionID }
    }

    func extend(_ selected: [TrayItem], byDays days: Int) {
        let now = Date()
        edit(selected) {
            $0.isPinned = false
            $0.cleanupError = nil
            $0.expiresAt = max($0.expiresAt ?? now, now).addingTimeInterval(Double(days) * 86400)
        }
    }

    private func expiryDays(in collectionID: UUID) -> Int {
        collections.first { $0.id == collectionID }?.expiryDaysOverride ?? settings.tray.ttlDays
    }

    func applyGlobalTTLToExistingItems() {
        items = TrayExpiryPolicy.applying(days: settings.tray.ttlDays, to: items)
        persist()
        pruneExpired()
    }

    func expiryPresentation(for item: TrayItem, now: Date = Date()) -> TrayExpiryPresentation? {
        TrayExpiryPresentation.make(for: item, now: now, lifetimeDays: expiryDays(in: item.collectionID))
    }

    func soonestExpiry(in collectionID: UUID, now: Date = Date()) -> TrayExpiryPresentation? {
        let collectionItems = items.filter { $0.collectionID == collectionID }
        guard let item = collectionItems.filter({ !$0.isPinned }).min(by: {
            ($0.expiresAt ?? .distantFuture) < ($1.expiresAt ?? .distantFuture)
        }), let expiry = item.expiresAt, expiry.timeIntervalSince(now) < 86400 else { return nil }
        return expiryPresentation(for: item, now: now)
    }

    func clear() {
        remove(items)
    }

    func fileURL(for item: TrayItem) -> URL {
        item.url(relativeTo: storageRoot)
    }

    func thumbnail(for item: TrayItem) -> NSImage? {
        _ = thumbnailGeneration
        return imageCache.image(forKey: thumbnailKey(for: item))
    }

    func items(withIDs ids: Set<UUID>) -> [TrayItem] {
        items.filter { ids.contains($0.id) }
    }

    func itemProvider(for item: TrayItem, movingIDs: Set<UUID>? = nil) -> NSItemProvider {
        let managedURL = fileURL(for: item)
        let provider = NSItemProvider(contentsOf: managedURL) ?? NSItemProvider()
        provider.suggestedName = item.displayName
        switch item.kind {
        case .url:
            if let raw = item.sourceURL, let url = URL(string: raw) {
                provider.registerObject(url as NSURL, visibility: .all)
                provider.registerObject(raw as NSString, visibility: .all)
            }
        case .text:
            if let text = item.text {
                provider.registerObject(text as NSString, visibility: .all)
            }
        case .file, .image:
            break
        }
        let ids = movingIDs ?? [item.id]
        if let data = try? JSONEncoder().encode(Array(ids)) {
            provider.registerDataRepresentation(
                forTypeIdentifier: TrayDropCapabilities.internalItemIDsType,
                visibility: .ownProcess
            ) { completion in
                completion(data, nil)
                return nil
            }
        }
        return provider
    }

    func open(_ item: TrayItem) {
        if item.kind == .url, let raw = item.sourceURL, let url = URL(string: raw) {
            NSWorkspace.shared.open(url)
        } else {
            NSWorkspace.shared.open(fileURL(for: item))
        }
    }

    func copyPaths(_ selected: [TrayItem]) {
        guard !selected.isEmpty else { return }
        let value = selected.map { fileURL(for: $0).path }.joined(separator: "\n")
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(value, forType: .string)
    }

    func copyContent(_ selected: [TrayItem]) {
        let values = selected.compactMap { item -> String? in
            switch item.kind {
            case .text: item.text
            case .url: item.sourceURL
            case .file, .image: nil
            }
        }
        guard !values.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(values.joined(separator: "\n"), forType: .string)
    }

    func setPinned(_ selected: [TrayItem], pinned: Bool) {
        edit(selected) {
            $0.isPinned = pinned
            $0.cleanupError = nil
            $0.expiresAt = pinned ? nil : TrayExpiryPolicy.deadline(
                addedAt: Date(), days: expiryDays(in: $0.collectionID)
            )
        }
    }

    func remove(_ selected: [TrayItem]) {
        delete(selected) { [weak self] failed in
            if !failed.isEmpty {
                self?.warn("Remove Incomplete", "Will retry later")
            }
        }
    }

    /// Deletes the payload folders off-main and publishes only what was deleted; `finish` gets the ids that failed.
    private func delete(_ selected: [TrayItem], finish: @escaping @MainActor (Set<UUID>) -> Void = { _ in }) {
        let ids = Set(selected.map(\.id))
        quickLook.closeIfContains(ids)
        let root = storageRoot
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let failed = ids.filter { id in
                let folder = root.appendingPathComponent(id.uuidString, isDirectory: true)
                guard FileManager.default.fileExists(atPath: folder.path) else { return false }
                return (try? FileManager.default.removeItem(at: folder)) == nil
            }
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.items.removeAll { ids.contains($0.id) && !failed.contains($0.id) }
                self.update(failed) { $0.cleanupError = true }
                finish(failed)
                self.persist()
                self.scheduleNearestExpiry()
            }
        }
    }

    func rename(_ item: TrayItem, to proposedName: String) {
        guard let name = TrayFileNamePolicy.validated(proposedName) else {
            warn("Rename Failed", "Choose a valid file name")
            return
        }
        guard name != item.displayName else { return }
        quickLook.closeIfContains([item.id])
        let root = storageRoot
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let relativePath = Self.renameFiles(of: item, to: name, root: root)
            Task { @MainActor [weak self] in
                guard let self else { return }
                guard let relativePath else {
                    return self.warn("Rename Failed", "The original item is unchanged")
                }
                guard self.items.contains(where: { $0.id == item.id }) else { return }
                self.update([item.id]) {
                    $0.displayName = name
                    $0.relativePath = relativePath
                }
                self.persist()
            }
        }
    }

    func compress(_ selected: [TrayItem]) {
        guard !selected.isEmpty else { return }
        let urls = selected.map { fileURL(for: $0) }
        let folder = shareStagingRoot.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let pipeline = ingestionPipeline
        let context = ingestionContext(collectionID: selected[0].collectionID)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            defer { try? FileManager.default.removeItem(at: folder) }
            guard let archive = Self.makeArchive(of: urls, in: folder) else {
                Task { @MainActor [weak self] in self?.warn("Compress Failed", "No items were changed") }
                return
            }
            let item = try? pipeline.materialize(
                .file(archive, typeIdentifier: UTType.zip.identifier),
                context: context
            )
            Task { @MainActor [weak self] in
                self?.add(item.map { [$0] } ?? [], failedCount: item == nil ? 1 : 0)
            }
        }
    }

    private func moveOriginalFiles(_ urls: [URL], collectionID: UUID) -> Bool {
        var seen = Set<String>()
        let sources = urls.filter {
            $0.isFileURL && seen.insert($0.standardizedFileURL.path).inserted
        }
        guard !sources.isEmpty else { return false }
        let pipeline = ingestionPipeline
        let root = storageRoot
        let context = ingestionContext(collectionID: collectionID)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let outcomes = sources.map { Self.moveIn($0, root: root, pipeline: pipeline, context: context) }
            let items = outcomes.compactMap(\.item)
            let retained = outcomes.count(where: { $0.item != nil && $0.originalRetained })
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.add(items, failedCount: outcomes.count - items.count)
                if retained > 0 {
                    self.warn("Copied; Original Retained", "\(retained) source item(s) could not be removed")
                } else if !items.isEmpty {
                    self.activities.peek(
                        title: "Moved to \(self.activeCollection.name)",
                        message: items.count == 1 ? items[0].displayName : "\(items.count) items",
                        symbol: "tray.and.arrow.down.fill", tint: .success
                    )
                }
            }
        }
        return true
    }

    /// Renames on the same volume. Across volumes it copies, checks the copy, and only then deletes the original.
    private nonisolated static func moveIn(
        _ source: URL,
        root: URL,
        pipeline: TrayIngestionPipeline,
        context: TrayIngestionContext
    ) -> (item: TrayItem?, originalRetained: Bool) {
        guard moveEligibility(for: source) == .eligible else {
            return (try? pipeline.materialize(fileInput(source), context: context), true)
        }
        let coordinator = NSFileCoordinator()
        if isSameVolume(source, root),
           let moved = coordinateSameVolumeMove(
               source: source, coordinator: coordinator, pipeline: pipeline, context: context
           )
        {
            return (moved, false)
        }

        var error: NSError?
        var copy: TrayItem?
        coordinator.coordinate(readingItemAt: source, options: [], error: &error) { url in
            copy = try? pipeline.materialize(fileInput(url), context: context)
        }
        guard let copy else { return (nil, true) }
        guard error == nil, verifyManaged(item: copy, root: root) else {
            try? FileManager.default.removeItem(at: root.appendingPathComponent(copy.id.uuidString, isDirectory: true))
            return (nil, true)
        }

        var removed = false
        coordinator.coordinate(writingItemAt: source, options: .forDeleting, error: &error) { url in
            removed = (try? FileManager.default.removeItem(at: url)) != nil
        }
        return (copy, !removed || error != nil)
    }

    private func persist() {
        persistence.save(
            TrayStore(
                schemaVersion: TrayStore.currentSchemaVersion,
                collections: collections, items: items
            ).normalized,
            to: storeFile
        )
    }

    private func pruneExpired() {
        expiryTask?.cancel()
        let now = Date()
        let expired = items.filter {
            !$0.isPinned && $0.expiresAt.map { $0 <= now } == true
        }
        guard !expired.isEmpty else {
            scheduleNearestExpiry()
            return
        }
        delete(expired)
    }

    private func scheduleNearestExpiry() {
        expiryTask?.cancel()
        guard let deadline = TrayExpiryPolicy.nearestDeadline(in: items, after: Date()) else {
            expiryTask = nil
            return
        }
        let delay = max(deadline.timeIntervalSinceNow, 0)
        expiryTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled else { return }
            self?.pruneExpired()
        }
    }

    private func ingestionContext(collectionID: UUID) -> TrayIngestionContext {
        let addedAt = Date()
        return TrayIngestionContext(
            collectionID: collectionID,
            expiresAt: TrayExpiryPolicy.deadline(addedAt: addedAt, days: expiryDays(in: collectionID)),
            addedAt: addedAt
        )
    }

    func clearShareStaging() {
        let fm = FileManager.default
        guard let entries = try? fm.contentsOfDirectory(at: shareStagingRoot, includingPropertiesForKeys: nil)
        else { return }
        for entry in entries {
            try? fm.removeItem(at: entry)
        }
    }

    private func thumbnailKey(for item: TrayItem) -> String {
        "tray.\(item.id.uuidString)"
    }

    private func preloadThumbnails() {
        let root = storageRoot
        let cache = imageCache
        let pending = items.map { ($0, thumbnailKey(for: $0)) }
        DispatchQueue.global(qos: .utility).async { [weak self] in
            var loaded = false
            for (item, key) in pending where cache.image(forKey: key) == nil {
                let url = item.thumbnailURL(relativeTo: root)
                guard let data = try? Data(contentsOf: url),
                      let image = cache.downsample(data: data, maxDimension: 160) else { continue }
                cache.store(image, forKey: key)
                loaded = true
            }
            guard loaded else { return }
            Task { @MainActor in self?.thumbnailGeneration += 1 }
        }
    }

    private nonisolated static func stageCopy(_ source: URL, root: URL) -> URL? {
        let folder = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let destination = folder.appendingPathComponent(source.lastPathComponent)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try FileManager.default.copyItem(at: source, to: destination)
            return destination
        } catch {
            Log.tray.error("Share staging copy failed: \(error.localizedDescription)")
            return nil
        }
    }

    private nonisolated static func inferredTypeIdentifier(for url: URL) -> String {
        if let values = try? url.resourceValues(forKeys: [.contentTypeKey]),
           let type = values.contentType
        {
            return type.identifier
        }
        return UTType(filenameExtension: url.pathExtension)?.identifier
            ?? UTType.data.identifier
    }

    nonisolated static func moveEligibility(for source: URL) -> TrayMoveEligibility {
        let values = try? source.resourceValues(forKeys: [
            .volumeIsReadOnlyKey, .isUbiquitousItemKey,
            .ubiquitousItemDownloadingStatusKey,
        ])
        let descriptor = TrayMoveSourceDescriptor(
            isFileURL: source.isFileURL,
            isWritable: FileManager.default.isWritableFile(
                atPath: source.deletingLastPathComponent().path
            ),
            volumeIsReadOnly: values?.volumeIsReadOnly ?? true,
            isUbiquitous: values?.isUbiquitousItem ?? false,
            isDownloaded: values?.isUbiquitousItem != true
                || values?.ubiquitousItemDownloadingStatus == .current
        )
        return TrayMoveEligibility.evaluate(descriptor)
    }

    private nonisolated static func isSameVolume(_ source: URL, _ destinationRoot: URL) -> Bool {
        let sourceID = try? source.resourceValues(forKeys: [.volumeIdentifierKey]).volumeIdentifier
        let destinationID = try? destinationRoot.resourceValues(
            forKeys: [.volumeIdentifierKey]
        ).volumeIdentifier
        guard let sourceID, let destinationID else { return false }
        return String(describing: sourceID) == String(describing: destinationID)
    }

    private nonisolated static func coordinateSameVolumeMove(
        source: URL,
        coordinator: NSFileCoordinator,
        pipeline: TrayIngestionPipeline,
        context: TrayIngestionContext
    ) -> TrayItem? {
        var coordinationError: NSError?
        var item: TrayItem?
        coordinator.coordinate(
            writingItemAt: source, options: .forMoving, error: &coordinationError
        ) { coordinatedURL in
            item = try? pipeline.materializeMovingFile(
                coordinatedURL,
                typeIdentifier: inferredTypeIdentifier(for: coordinatedURL),
                context: context
            )
        }
        return coordinationError == nil ? item : nil
    }

    private nonisolated static func verifyManaged(item: TrayItem, root: URL) -> Bool {
        let url = item.url(relativeTo: root)
        guard FileManager.default.isReadableFile(atPath: url.path),
              let values = try? url.resourceValues(forKeys: [.fileSizeKey, .isDirectoryKey])
        else { return false }
        return values.isDirectory == true || Int64(values.fileSize ?? -1) == item.byteSize
    }

    private nonisolated static func webURL(from value: NSSecureCoding?) -> URL? {
        if let url = value as? URL {
            return url
        }
        if let string = value as? String {
            return URL(string: string)
        }
        if let data = value as? Data,
           let string = String(data: data, encoding: .utf8)
        {
            return URL(string: string.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return nil
    }

    private nonisolated static func plainText(from value: NSSecureCoding?) -> String? {
        if let string = value as? String {
            return string
        }
        if let data = value as? Data {
            return String(data: data, encoding: .utf8)
        }
        if let url = value as? URL {
            return url.absoluteString
        }
        return nil
    }

    private nonisolated static func pngData(from image: NSImage) -> Data? {
        guard let tiff = image.tiffRepresentation,
              let bitmap = NSBitmapImageRep(data: tiff) else { return nil }
        return bitmap.representation(using: .png, properties: [:])
    }

    /// Renames the payload and its thumbnail together, or neither. Returns the new relative path.
    private nonisolated static func renameFiles(of item: TrayItem, to name: String, root: URL) -> String? {
        let oldURL = item.url(relativeTo: root)
        let newURL = oldURL.deletingLastPathComponent().appendingPathComponent(name)
        let oldThumbnail = item.thumbnailURL(relativeTo: root)
        let newThumbnail = newURL.deletingPathExtension().appendingPathExtension("thumbnail.png")
        guard !FileManager.default.fileExists(atPath: newURL.path) else { return nil }
        do {
            try FileManager.default.moveItem(at: oldURL, to: newURL)
            if FileManager.default.fileExists(atPath: oldThumbnail.path),
               oldThumbnail != newThumbnail
            {
                do {
                    if FileManager.default.fileExists(atPath: newThumbnail.path) {
                        try FileManager.default.removeItem(at: newThumbnail)
                    }
                    try FileManager.default.moveItem(at: oldThumbnail, to: newThumbnail)
                } catch {
                    try? FileManager.default.moveItem(at: newURL, to: oldURL)
                    return nil
                }
            }
            return "\(item.id.uuidString)/\(name)"
        } catch {
            return nil
        }
    }

    private nonisolated static func makeArchive(of urls: [URL], in folder: URL) -> URL? {
        let archive = folder.appendingPathComponent("Archive.zip")
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let source: URL
            if urls.count == 1, let only = urls.first {
                source = only
            } else {
                let contents = folder.appendingPathComponent("Items", isDirectory: true)
                try FileManager.default.createDirectory(at: contents, withIntermediateDirectories: true)
                var existing = Set<String>()
                for url in urls {
                    guard let name = TrayFileNamePolicy.availableName(
                        url.lastPathComponent, existing: existing
                    ) else { continue }
                    try FileManager.default.copyItem(
                        at: url, to: contents.appendingPathComponent(name)
                    )
                    existing.insert(name)
                }
                source = contents
            }

            let arguments = ["-c", "-k", "--sequesterRsrc", "--keepParent", source.path, archive.path]
            guard (try? Subprocess.run("/usr/bin/ditto", arguments))?.status == 0,
                  FileManager.default.isReadableFile(atPath: archive.path)
            else { return nil }
            return archive
        } catch {
            return nil
        }
    }

    private nonisolated static func makeThumbnail(
        for item: TrayItem,
        root: URL,
        completion: @escaping @Sendable (NSImage?) -> Void
    ) {
        let fileURL = item.url(relativeTo: root)
        let request = QLThumbnailGenerator.Request(
            fileAt: fileURL,
            size: CGSize(width: 320, height: 320),
            scale: 2,
            representationTypes: .all
        )
        QLThumbnailGenerator.shared.generateBestRepresentation(for: request) { representation, _ in
            guard let cg = representation?.cgImage else { completion(nil); return }
            let rep = NSBitmapImageRep(cgImage: cg)
            guard let data = rep.representation(using: .png, properties: [:]) else {
                completion(nil)
                return
            }
            try? data.write(to: item.thumbnailURL(relativeTo: root), options: .atomic)
            completion(NSImage(cgImage: cg, size: NSSize(width: 160, height: 160)))
        }
    }
}

/// Collects what several item providers load on their own threads.
private final class ProviderBatch<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private let group = DispatchGroup()
    private var values: [Value] = []
    private var failedCount = 0

    /// Call the returned closure once, with nil when the provider had nothing usable.
    func expect() -> @Sendable (Value?) -> Void {
        group.enter()
        return { value in
            self.lock.withLock {
                if let value {
                    self.values.append(value)
                } else {
                    self.failedCount += 1
                }
            }
            self.group.leave()
        }
    }

    func notify(_ completion: @escaping @MainActor ([Value], Int) -> Void) {
        group.notify(queue: .main) {
            MainActor.assumeIsolated { completion(self.values, self.failedCount) }
        }
    }
}

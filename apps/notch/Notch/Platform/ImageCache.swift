import AppKit
import ImageIO
import UniformTypeIdentifiers

/// A 3000x3000 cover is about 36 MB decoded and 0.5 MB downsampled.
final class ImageCache: @unchecked Sendable {
    private let cache = NSCache<NSString, NSImage>()

    init() {
        cache.totalCostLimit = 48 * 1024 * 1024 // ~48 MB of decoded thumbnails
    }

    func image(forKey key: String) -> NSImage? {
        cache.object(forKey: key as NSString)
    }

    func store(_ image: NSImage, forKey key: String) {
        cache.setObject(image, forKey: key as NSString, cost: image.estimatedCost)
    }

    func downsample(data: Data, maxDimension: CGFloat, scale: CGFloat = 2) -> NSImage? {
        let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions) else { return nil }

        let maxPixel = Int((maxDimension * scale).rounded())
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        let size = NSSize(width: CGFloat(cg.width) / scale, height: CGFloat(cg.height) / scale)
        return NSImage(cgImage: cg, size: size)
    }

    /// Safe to call off the main actor.
    func makeArtwork(from data: Data, key: String, maxDimension: CGFloat) -> NSImage? {
        if let cached = image(forKey: key) {
            return cached
        }
        guard let image = downsample(data: data, maxDimension: maxDimension) else { return nil }
        store(image, forKey: key)
        return image
    }
}

private extension NSImage {
    var estimatedCost: Int {
        guard let rep = representations.first else { return 1 }
        return rep.pixelsWide * rep.pixelsHigh * 4
    }
}

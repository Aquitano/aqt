import AppKit
import NotchCore
import SwiftUI

/// SF Symbol names are the input; every glyph is drawn from the same 7×7 grid.
struct PixelIcon: View {
    let systemName: String
    var size: CGFloat = 16
    var tint: Color = .primary

    private var glyph: PixelGlyph {
        .resolve(systemName)
    }

    var body: some View {
        Canvas(rendersAsynchronously: false) { context, canvasSize in
            for cell in glyph.cells(in: canvasSize) {
                context.fill(Path(cell), with: .color(tint))
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// Pixel counterpart to `Label(_:systemImage:)` for status and Settings rows.
struct PixelLabel: View {
    let title: String
    let systemName: String
    var size: CGFloat = 14
    var tint: Color = .primary

    var body: some View {
        HStack(spacing: 6) {
            PixelIcon(systemName: systemName, size: size, tint: tint)
            Text(title)
        }
        .accessibilityElement(children: .combine)
    }
}

/// Produces the same pixel mark for the AppKit menu-bar status item.
@MainActor
enum PixelIconImage {
    static func image(systemName: String, size: CGFloat = 18) -> NSImage {
        let glyph = PixelGlyph.resolve(systemName)
        let image = NSImage(size: NSSize(width: size, height: size), flipped: false) { rect in
            NSGraphicsContext.current?.shouldAntialias = false
            NSColor.black.setFill()
            for cell in glyph.cells(in: rect.size) {
                NSRect(x: cell.minX, y: rect.height - cell.maxY, width: cell.width, height: cell.height).fill()
            }
            return true
        }
        image.isTemplate = true
        image.accessibilityDescription = "Notch"
        return image
    }
}

private enum PixelGlyph {
    case notch, music, play, backward, tray, grid, gear, warning, check, hourglass
    case minus, trash, terminal, shuffle, repeatMode, note, moon, leaf, clock
    case calendar, bolt, share, radio, wifi, location, speaker, mute, sun
    case cloud, rain, snow, fog, storm, headphones, keyboard, mouse, layers
    case spark, code, braces, shell, battery, eye, clipboard, link
    case plus, pause, folder, open, photo, power, xmark

    /// First match wins, so a longer name must come before its prefix ("cloud.bolt" before "cloud").
    private static let bySymbol: [(symbol: String, glyph: PixelGlyph)] = [
        ("rectangle.tophalf", .notch),
        ("speaker.slash", .mute),
        ("speaker", .speaker),
        ("homepod", .speaker),
        ("cloud.bolt", .storm),
        ("cloud.snow", .snow),
        ("cloud.rain", .rain),
        ("cloud.drizzle", .rain),
        ("heavyrain", .rain),
        ("cloud.fog", .fog),
        ("cloud", .cloud),
        ("moon", .moon),
        ("sun", .sun),
        ("brightness", .sun),
        ("music", .music),
        ("pause", .pause),
        ("backward", .backward),
        ("arrow.up.forward", .open),
        ("forward", .play),
        ("play", .play),
        ("tray", .tray),
        ("folder", .folder),
        ("photo", .photo),
        ("power", .power),
        ("plus", .plus),
        ("square.2.layers", .layers),
        ("square.grid", .grid),
        ("gear", .gear),
        ("exclamation", .warning),
        ("xmark", .xmark),
        ("stop", .xmark),
        ("checkmark", .check),
        ("hourglass", .hourglass),
        ("minus", .minus),
        ("trash", .trash),
        ("terminal", .terminal),
        ("shuffle", .shuffle),
        ("repeat", .repeatMode),
        ("note", .note),
        ("leaf", .leaf),
        ("clock", .clock),
        ("timer", .clock),
        ("calendar", .calendar),
        ("battery", .battery),
        ("clipboard", .clipboard),
        ("eye", .eye),
        ("link", .link),
        ("bolt", .bolt),
        ("airdrop", .share),
        ("paperplane", .share),
        ("wifi", .wifi),
        ("location", .location),
        ("radiowave", .radio),
        ("wave.3", .radio),
        ("airpods", .headphones),
        ("headphone", .headphones),
        ("keyboard", .keyboard),
        ("mouse", .mouse),
        ("sparkle", .spark),
        ("chevron.left", .code),
        ("curly", .braces),
        ("fossil", .shell),
    ]

    static func resolve(_ rawName: String) -> PixelGlyph {
        let name = rawName.lowercased()
        return bySymbol.first { name.contains($0.symbol) }?.glyph ?? .spark
    }

    /// Seven 7-bit rows, top to bottom.
    var rows: [UInt8] {
        switch self {
        case .notch: bits("#######", "#######", "##...##", "#.....#", "#.###.#", "#.###.#", ".......")
        case .music: bits("....##.", "....##.", "..####.", "..#..#.", "..#..#.", ".##.###", ".#..##.")
        case .play: bits("..#....", "..##...", "..###..", "..####.", "..###..", "..##...", "..#....")
        case .backward: bits("....#..", "...##..", "..###..", ".####..", "..###..", "...##..", "....#..")
        case .tray: bits("...#...", "..###..", "...#...", "...#...", ".#...#.", ".#####.", "..###..")
        case .grid: bits(".......", ".##.##.", ".##.##.", ".......", ".##.##.", ".##.##.", ".......")
        case .gear: bits("..#.#..", ".#####.", "##.#.##", ".#.###.", "##.#.##", ".#####.", "..#.#..")
        case .warning: bits("...#...", "..###..", "..#.#..", ".##.##.", ".#...#.", "##.#.##", "#######")
        case .check: bits("......#", ".....##", "#...##.", ".#.##..", "..##...", "..#....", ".......")
        case .hourglass: bits(".#####.", ".#...#.", "..#.#..", "...#...", "..#.#..", ".#...#.", ".#####.")
        case .minus: bits(".......", ".......", ".......", ".#####.", ".......", ".......", ".......")
        case .trash: bits("..###..", ".#####.", ".#...#.", ".#.#.#.", ".#.#.#.", ".#...#.", ".#####.")
        case .terminal: bits(".......", ".#.....", "..#....", "...#...", "..#....", ".#..##.", "....##.")
        case .shuffle: bits(".##...#", "...#.#.", "....#..", "...#...", "..#....", ".#.###.", "#......")
        case .repeatMode: bits("..####.", ".#....#", "#.....#", "#..#..#", "#.....#", ".#....#", ".####..")
        case .note: bits("....##.", "....##.", "....##.", "..####.", "..#..#.", ".##.##.", ".#..#..")
        case .moon: bits("...###.", ".#####.", "##.....", "##.....", "##.....", ".#####.", "...###.")
        case .leaf: bits("....##.", "..####.", ".####..", ".###...", "..##...", "...#...", "...#...")
        case .clock: bits("..###..", ".#...#.", "#..#..#", "#..##.#", "#.....#", ".#...#.", "..###..")
        case .calendar: bits(".#...#.", ".#...#.", ".#####.", "#.....#", "#.#.#.#", "#.....#", ".#####.")
        case .bolt: bits("....#..", "...##..", "..###..", ".#####.", "...##..", "..##...", "..#....")
        case .share: bits("...#...", "..###..", ".#.#.#.", "#..#..#", "...#...", "..###..", ".#####.")
        case .radio: bits("...#...", "..#.#..", ".#...#.", "#..#..#", ".#...#.", "..#.#..", "...#...")
        case .wifi: bits(".......", ".#####.", "#.....#", "..###..", ".#...#.", "...#...", "...#...")
        case .location: bits("..###..", ".#...#.", "#.....#", "#..#..#", ".#...#.", "..###..", "...#...")
        case .speaker: bits(".......", "..#....", ".##..#.", "###...#", "###...#", ".##..#.", "..#....")
        case .mute: bits("..#...#", ".##..#.", "###.#..", "###....", "###.#..", ".##..#.", "..#...#")
        case .sun: bits("..#.#..", "...#...", ".#.#.#.", "..###..", ".#####.", "..###..", "...#...")
        case .cloud: bits(".......", "..###..", ".#...#.", "#######", "#######", ".#####.", ".......")
        case .rain: bits("..###..", ".#...#.", "#######", ".#####.", ".#.#.#.", "#.#.#..", ".......")
        case .snow: bits("..###..", ".#...#.", "#######", ".#####.", "..#.#..", ".#.#.#.", "..#.#..")
        case .fog: bits("..###..", ".#...#.", "#######", ".#####.", ".......", ".#####.", "..###..")
        case .storm: bits("..###..", ".#...#.", "#######", ".#####.", "...##..", "..##...", "..#....")
        case .headphones: bits("..###..", ".#...#.", "#.....#", "#.....#", "##...##", "##...##", ".#...#.")
        case .keyboard: bits(".......", ".#####.", "#.#.#.#", "#.#.#.#", "#.....#", ".#####.", ".......")
        case .mouse: bits("..###..", ".#.#.#.", "#..#..#", "#..#..#", "#.....#", ".#...#.", "..###..")
        case .layers: bits("..###..", ".#...#.", "..###..", ".#...#.", "..###..", ".#####.", ".......")
        case .spark: bits("...#...", "#..#..#", "..###..", ".#####.", "..###..", "#..#..#", "...#...")
        case .code: bits(".#...#.", "..#.#..", "...#...", "..#.#..", ".#...#.", "....###", "....###")
        case .braces: bits("..##.##", ".#...#.", ".#...#.", "##...##", ".#...#.", ".#...#.", "..##.##")
        case .shell: bits("..###..", ".#...#.", "#.#.#.#", "#.....#", ".#.#.#.", "..###..", "...#...")
        case .battery: bits(".......", ".#####.", "#.....#", "#.###.#", "#.###.#", "#.....#", ".#####.")
        case .eye: bits(".......", "..###..", ".#...#.", "#..#..#", ".#...#.", "..###..", ".......")
        case .clipboard: bits("..###..", ".#####.", ".#...#.", ".#.###.", ".#...#.", ".#####.", ".......")
        case .link: bits(".......", ".###...", "#...#..", "..###..", ".#...#.", "..###..", ".......")
        case .plus: bits(".......", "...#...", "...#...", ".#####.", "...#...", "...#...", ".......")
        case .pause: bits(".......", ".##.##.", ".##.##.", ".##.##.", ".##.##.", ".##.##.", ".......")
        case .folder: bits(".......", ".##....", ".#####.", ".#....#", ".#....#", ".#####.", ".......")
        case .open: bits("...#...", "..###..", ".#.#.#.", "...#...", "##.#.##", "#.....#", "#######")
        case .photo: bits(".......", "..#....", ".#####.", "#.....#", "#.#.#.#", "#..#..#", "#######")
        case .power: bits("...#...", "...#...", ".#.#.#.", "#.....#", "#.....#", ".#...#.", "..###..")
        case .xmark: bits(".......", ".#...#.", "..#.#..", "...#...", "..#.#..", ".#...#.", ".......")
        }
    }

    /// The filled cells, measured from the top left.
    func cells(in size: CGSize) -> [CGRect] {
        let cell = max(1, floor(min(size.width, size.height) / 7))
        // The margin stays unrounded: on Retina a half-point is a physical pixel, and flooring it pushed glyphs
        // toward the top left.
        let left = (size.width - cell * 7) / 2 + opticalOffset.x * cell
        let top = (size.height - cell * 7) / 2 + opticalOffset.y * cell
        return rows.enumerated().flatMap { row, bits in
            let columns = (0 ..< 7).filter { bits & UInt8(1 << (6 - $0)) != 0 }
            return columns.map { column in
                CGRect(x: left + CGFloat(column) * cell, y: top + CGFloat(row) * cell, width: cell, height: cell)
            }
        }
    }

    /// Sub-cell corrections for glyphs that cannot be balanced on an odd grid.
    var opticalOffset: CGPoint {
        switch self {
        case .terminal:
            CGPoint(x: 0, y: -0.5)
        case .clipboard:
            CGPoint(x: 0, y: 0.5)
        default:
            .zero
        }
    }

    private func bits(_ rows: String...) -> [UInt8] {
        rows.map { row in
            row.reduce(UInt8(0)) { ($0 << 1) | ($1 == "#" ? 1 : 0) }
        }
    }
}

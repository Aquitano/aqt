import SwiftUI

/// SF Symbols only ships quarter-step battery glyphs and has no `battery.<level>.bolt` variant.
struct BatteryIndicator: View {
    let level: Int // 0...100
    let charging: Bool
    let tint: Color

    var width: CGFloat = 26
    var height: CGFloat = 13

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var fraction: CGFloat {
        min(max(CGFloat(level) / 100, 0), 1)
    }

    var body: some View {
        HStack(spacing: 1.5) {
            ZStack(alignment: .leading) {
                RoundedRectangle(cornerRadius: 3.5, style: .continuous)
                    .stroke(.white.opacity(0.45), lineWidth: 1.2)

                RoundedRectangle(cornerRadius: 2, style: .continuous)
                    .fill(tint)
                    .padding(2)
                    // At least 6: the 2pt padding eats 4pt, and a bare "+ 4" is invisible at 0%.
                    .frame(width: max(6, (width - 4) * fraction + 4))

                if charging {
                    PixelIcon(systemName: "bolt.fill", size: 9, tint: .white)
                        .frame(maxWidth: .infinity)
                        .shadow(radius: 1)
                }
            }
            .frame(width: width, height: height)

            Capsule(style: .continuous)
                .fill(.white.opacity(0.45))
                .frame(width: 2, height: height * 0.42)
        }
        .animation(reduceMotion ? nil : .snappy, value: level)
        .animation(reduceMotion ? nil : .snappy, value: charging)
    }
}

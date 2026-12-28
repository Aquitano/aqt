import SwiftUI

struct HUDOverlayView: View {
    let namespace: Namespace.ID

    @Environment(HUDManager.self) private var hud

    var body: some View {
        HStack(spacing: 10) {
            PixelIcon(
                systemName: hud.kind.symbol,
                size: 16,
                tint: .white
            )
            .frame(width: 20)

            Text(hud.kind.title)
                .font(.system(size: 13, weight: .semibold))
                .lineLimit(1)

            Spacer(minLength: 8)

            progressBar
                .frame(width: 96)

            Text("\(percent)")
                .font(.system(size: 12, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(.white.opacity(0.85))
                .frame(width: 26, alignment: .trailing)
                .contentTransition(.numericText())
                .animation(.snappy(duration: 0.15), value: percent)
        }
        .foregroundStyle(.white)
        .padding(.horizontal, 18)
        .frame(width: 264, height: 44)
        .glassEffect(.regular, in: .capsule)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityLabel)
    }

    private var progressBar: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(.white.opacity(0.22))
                Capsule()
                    .fill(barTint)
                    .frame(width: max(geo.size.height, geo.size.width * clampedValue))
            }
        }
        .frame(height: 6)
        .animation(.easeOut(duration: 0.15), value: clampedValue)
    }

    private var barTint: Color {
        switch hud.kind {
        case .brightness: .yellow
        case .volume: .white
        case .mute: .white.opacity(0.35)
        }
    }

    private var clampedValue: Double {
        min(max(hud.value, 0), 1)
    }

    private var percent: Int {
        Int((clampedValue * 100).rounded())
    }

    private var accessibilityLabel: String {
        if hud.kind == .mute {
            return "Muted"
        }
        return "\(hud.kind.title) \(percent) percent"
    }
}

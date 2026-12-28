import NotchCore
import SwiftUI

/// The scroll is a sleeping task loop, so an idle or fitting label costs nothing.
struct MarqueeText: View {
    let text: String
    var font: Font = .body
    var isActive: Bool = false

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var containerWidth: CGFloat = 0
    @State private var textWidth: CGFloat = 0
    @State private var offset: CGFloat = 0

    private let pointsPerSecond: Double = 28
    private let endPause: Double = 1.0
    private let startPause: Double = 1.2

    private var overflow: CGFloat {
        max(0, textWidth - containerWidth)
    }

    private var shouldScroll: Bool {
        isActive && !reduceMotion && overflow > 0.5
    }

    private var legDuration: Double {
        max(2.0, Double(overflow) / pointsPerSecond)
    }

    var body: some View {
        content
            .frame(maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { containerWidth = $0 }
            .background(alignment: .leading) { widthProbe }
            .clipped()
            .task(id: ScrollKey(active: shouldScroll, distance: overflow.rounded(), text: text)) {
                await runScroll()
            }
    }

    @ViewBuilder
    private var content: some View {
        if shouldScroll {
            Text(text)
                .font(font)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .offset(x: offset)
        } else {
            Text(text)
                .font(font)
                .lineLimit(1)
                .truncationMode(.tail)
        }
    }

    /// Hidden copy of the text at its natural width, used only to measure overflow.
    private var widthProbe: some View {
        Text(text)
            .font(font)
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { textWidth = $0 }
            .hidden()
            .allowsHitTesting(false)
    }

    private func runScroll() async {
        offset = 0
        guard shouldScroll else { return }

        let distance = overflow
        let duration = legDuration
        let curve = Animation.easeInOut(duration: duration)

        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(startPause))
            if Task.isCancelled {
                break
            }
            withAnimation(curve) { offset = -distance }

            try? await Task.sleep(for: .seconds(duration + endPause))
            if Task.isCancelled {
                break
            }
            withAnimation(curve) { offset = 0 }

            try? await Task.sleep(for: .seconds(duration + endPause))
        }
    }
}

private struct ScrollKey: Equatable {
    let active: Bool
    let distance: CGFloat
    let text: String
}

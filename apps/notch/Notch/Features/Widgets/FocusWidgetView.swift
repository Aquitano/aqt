import SwiftUI

struct FocusWidgetView: View {
    @Environment(FocusManager.self) private var focus

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if focus.authorized {
                status
            } else {
                accessPrompt
            }
        }
        .notchCard()
        .accessibilityElement(children: .combine)
        .accessibilityLabel(focus.authorized
            ? "Focus \(focus.isOn ? "on" : "off")"
            : "Focus access needed")
    }

    private var status: some View {
        VStack(alignment: .leading, spacing: 0) {
            PixelIcon(
                systemName: focus.isOn ? "moon.fill" : "moon",
                size: 17,
                tint: focus.isOn ? .accentColor : .white.opacity(0.7)
            )

            Spacer(minLength: 4)

            Text("Focus")
                .font(.headline)
                .foregroundStyle(.white)
                .lineLimit(1)

            Text(focus.isOn ? "On" : "Off")
                .font(.subheadline)
                .foregroundStyle(.white.opacity(0.6))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    /// Without the grant the tile would show "Off" for an unknown state.
    private var accessPrompt: some View {
        VStack(alignment: .leading, spacing: 4) {
            PixelIcon(
                systemName: "moon.zzz",
                size: 17,
                tint: .white.opacity(0.7)
            )

            Spacer(minLength: 4)

            Button {
                focus.requestAccess()
            } label: {
                Text("Enable")
                    .font(.callout.weight(.semibold))
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

import CoreLocation
import NotchCore
import SwiftUI

struct WeatherWidgetView: View {
    @Environment(WeatherManager.self) private var weather

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let snapshot = weather.snapshot {
                current(snapshot)
                Spacer(minLength: 6)
                forecast(snapshot.daily)
            } else if needsLocationAccess {
                accessPrompt
            } else if weather.fetchFailed {
                fetchFailedPrompt
            } else {
                placeholder
            }
        }
        .notchCard()
        .accessibilityElement(children: .combine)
    }

    /// An authorized but empty snapshot is a network gap, not a permission problem.
    private var needsLocationAccess: Bool {
        switch weather.authorization {
        case .notDetermined, .denied, .restricted: true
        default: false
        }
    }

    private func current(_ s: WeatherSnapshot) -> some View {
        HStack(spacing: 10) {
            PixelIcon(
                systemName: s.symbolName,
                size: 32,
                tint: weatherTint(s.symbolName)
            )
            .frame(width: 32, height: 32)

            VStack(alignment: .leading, spacing: 1) {
                Text("\(Int(s.temperature.rounded()))\(s.unit.suffix)")
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(.white)
                    .contentTransition(.numericText())
                    .animation(.snappy, value: s.temperature)

                Text(subtitle(s))
                    .font(.caption)
                    .foregroundStyle(.white.opacity(0.7))
                    .lineLimit(1)
            }
        }
    }

    private func subtitle(_ s: WeatherSnapshot) -> String {
        guard let location = s.locationName, !location.isEmpty else { return s.conditionText }
        return "\(s.conditionText) · \(location)"
    }

    @ViewBuilder
    private func forecast(_ days: [WeatherDay]) -> some View {
        let visible = Array(days.prefix(4))
        if !visible.isEmpty {
            HStack(alignment: .top, spacing: 0) {
                ForEach(visible) { day in
                    VStack(spacing: 3) {
                        Text(weekday(for: day.date))
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.white.opacity(0.7))

                        PixelIcon(
                            systemName: day.symbolName,
                            size: 16,
                            tint: weatherTint(day.symbolName)
                        )
                        .frame(height: 16)

                        HStack(spacing: 3) {
                            Text("\(Int(day.high.rounded()))°")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.white)
                            Text("\(Int(day.low.rounded()))°")
                                .font(.caption2)
                                .foregroundStyle(.white.opacity(0.55))
                        }
                    }
                    .frame(maxWidth: .infinity)
                }
            }
        }
    }

    private var fetchFailedPrompt: some View {
        VStack(alignment: .leading, spacing: 8) {
            PixelIcon(
                systemName: "wifi.exclamationmark",
                size: 22,
                tint: .white.opacity(0.6)
            )

            Text("Couldn't load the weather.")
                .font(.callout)
                .foregroundStyle(.white.opacity(0.55))
                .fixedSize(horizontal: false, vertical: true)

            Button {
                weather.refresh()
            } label: {
                Text("Retry")
                    .font(.callout.weight(.semibold))
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
        }
    }

    private var accessPrompt: some View {
        VStack(alignment: .leading, spacing: 8) {
            PixelIcon(
                systemName: "location.slash",
                size: 22,
                tint: .white.opacity(0.6)
            )

            Text("Show local weather for your location.")
                .font(.callout)
                .foregroundStyle(.white.opacity(0.55))
                .fixedSize(horizontal: false, vertical: true)

            Button {
                weather.requestAccess()
            } label: {
                Text("Enable Location")
                    .font(.callout.weight(.semibold))
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private var placeholder: some View {
        HStack(spacing: 10) {
            PixelIcon(
                systemName: "location.slash",
                size: 22,
                tint: .white.opacity(0.6)
            )

            VStack(alignment: .leading, spacing: 1) {
                Text("—")
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(.white)

                Text("Weather unavailable")
                    .font(.caption)
                    .foregroundStyle(.white.opacity(0.6))
            }
        }
    }

    private func weekday(for date: Date) -> String {
        date.formatted(.dateTime.weekday(.abbreviated))
    }

    private func weatherTint(_ symbol: String) -> Color {
        if symbol.contains("sun") {
            return .yellow
        }
        if symbol.contains("rain") || symbol.contains("drizzle") {
            return .cyan
        }
        if symbol.contains("snow") {
            return .white
        }
        if symbol.contains("bolt") {
            return .purple
        }
        if symbol.contains("moon") {
            return .indigo
        }
        return .white.opacity(0.72)
    }
}

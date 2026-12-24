import Foundation

package struct CalendarEvent: Identifiable, Equatable {
    package let id: String
    package var title: String
    package var start: Date
    package var end: Date
    package var isAllDay: Bool
    package var calendarColorHex: String?
    package var conferenceURL: URL?

    package init(
        id: String,
        title: String,
        start: Date,
        end: Date,
        isAllDay: Bool,
        calendarColorHex: String? = nil,
        conferenceURL: URL? = nil
    ) {
        self.id = id
        self.title = title
        self.start = start
        self.end = end
        self.isAllDay = isAllDay
        self.calendarColorHex = calendarColorHex
        self.conferenceURL = conferenceURL
    }

    package var isInProgress: Bool {
        let now = Date()
        return start <= now && now < end
    }
}

package struct WeatherSnapshot: Equatable {
    package var temperature: Double // in the user's unit
    package var symbolName: String
    package var conditionText: String
    package var locationName: String?
    package var unit: TemperatureUnit
    package var daily: [WeatherDay]

    package init(
        temperature: Double,
        symbolName: String,
        conditionText: String,
        locationName: String? = nil,
        unit: TemperatureUnit,
        daily: [WeatherDay]
    ) {
        self.temperature = temperature
        self.symbolName = symbolName
        self.conditionText = conditionText
        self.locationName = locationName
        self.unit = unit
        self.daily = daily
    }

    package enum TemperatureUnit: String, Codable { case celsius, fahrenheit
        package var suffix: String {
            self == .celsius ? "°C" : "°F"
        }
    }
}

package struct WeatherDay: Identifiable, Equatable {
    package var id: Date {
        date
    }

    package var date: Date
    package var high: Double
    package var low: Double
    package var symbolName: String

    package init(date: Date, high: Double, low: Double, symbolName: String) {
        self.date = date
        self.high = high
        self.low = low
        self.symbolName = symbolName
    }
}

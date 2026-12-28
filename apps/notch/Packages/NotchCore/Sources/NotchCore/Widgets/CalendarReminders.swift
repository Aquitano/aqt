import Foundation

package struct CalendarReminder: Equatable {
    package let fireAt: Date
    package let title: String
}

package enum CalendarReminders {
    package static func pending(events: [CalendarEvent], now: Date, lead: TimeInterval) -> [CalendarReminder] {
        events.compactMap { event in
            guard !event.isAllDay else { return nil }
            let fireAt = event.start.addingTimeInterval(-lead)
            guard fireAt > now else { return nil }
            return CalendarReminder(fireAt: fireAt, title: event.title)
        }
    }
}

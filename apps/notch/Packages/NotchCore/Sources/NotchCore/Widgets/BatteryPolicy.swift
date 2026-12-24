import Foundation

package struct BatterySnapshot: Equatable {
    package var percent: Int
    package var isCharging: Bool
    package var isPluggedIn: Bool
    package var isFullyCharged: Bool
    package var lowPowerMode: Bool

    package init(percent: Int, isCharging: Bool, isPluggedIn: Bool, isFullyCharged: Bool, lowPowerMode: Bool) {
        self.percent = percent
        self.isCharging = isCharging
        self.isPluggedIn = isPluggedIn
        self.isFullyCharged = isFullyCharged
        self.lowPowerMode = lowPowerMode
    }
}

package enum BatteryPolicy {
    package struct Config: Equatable {
        package var alertThreshold = 20

        package init(alertThreshold: Int = 20) {
            self.alertThreshold = alertThreshold
        }

        /// The dead band stops a percentage at the threshold from flapping.
        package var rearmThreshold: Int {
            min(alertThreshold + 5, 100)
        }

        package static let standard = Config()
    }

    package struct State: Equatable {
        package var lastPluggedIn = false
        package var lowBatteryNotified = false
        package var lowPowerMode = false

        package init(lastPluggedIn: Bool = false, lowBatteryNotified: Bool = false, lowPowerMode: Bool = false) {
            self.lastPluggedIn = lastPluggedIn
            self.lowBatteryNotified = lowBatteryNotified
            self.lowPowerMode = lowPowerMode
        }
    }

    package struct Output: Equatable {
        package var activities: [Activity]
        package var state: State
    }

    package static func decide(
        _ snapshot: BatterySnapshot,
        previous: State,
        config: Config = .standard,
        now: Date
    ) -> Output {
        var state = previous
        var activities: [Activity] = []

        if snapshot.isPluggedIn != state.lastPluggedIn {
            state.lastPluggedIn = snapshot.isPluggedIn
            if snapshot.isPluggedIn {
                activities.append(Activity(
                    kind: .charging(
                        percent: snapshot.percent,
                        isCharging: snapshot.isCharging,
                        isFull: snapshot.isFullyCharged
                    ),
                    priority: .high, createdAt: now, ttl: 4
                ))
            }
        }

        if snapshot.percent <= config.alertThreshold && !snapshot.isCharging && !state.lowBatteryNotified {
            state.lowBatteryNotified = true
            activities.append(Activity(
                kind: .lowBattery(percent: snapshot.percent),
                priority: .urgent, createdAt: now, ttl: 6
            ))
        } else if snapshot.percent > config.rearmThreshold || snapshot.isCharging {
            state.lowBatteryNotified = false
        }

        if snapshot.lowPowerMode != state.lowPowerMode {
            state.lowPowerMode = snapshot.lowPowerMode
            activities.append(Activity(
                kind: .lowPowerMode(on: snapshot.lowPowerMode),
                priority: .high, createdAt: now, ttl: 3
            ))
        }

        return Output(activities: activities, state: state)
    }
}

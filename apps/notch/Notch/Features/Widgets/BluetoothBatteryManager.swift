import AppKit
import Darwin
import Foundation
import IOBluetooth
import NotchCore

@MainActor
@Observable
final class BluetoothBatteryManager: NSObject {
    private(set) var devices: [BluetoothDevice] = []

    private unowned let activities: ActivityManager
    private var connectNotification: IOBluetoothUserNotification?
    private var scanning = false
    private var activationTask: Task<Void, Never>?

    init(activities: ActivityManager) {
        self.activities = activities
        super.init()
    }

    func start() {
        refresh()
        connectNotification = IOBluetoothDevice.register(
            forConnectNotifications: self,
            selector: #selector(deviceConnected(_:fromDevice:))
        )
        activationTask = Task { @MainActor [weak self] in
            for await _ in NotificationCenter.default.notifications(named: NSApplication.didBecomeActiveNotification) {
                self?.refresh()
            }
        }
    }

    func refresh() {
        guard !scanning else { return }
        scanning = true
        Task { @MainActor [weak self] in
            let scanned = await Task.detached(priority: .utility) {
                BluetoothBatteryManager.scan()
            }.value
            self?.apply(scanned)
        }
    }

    /// IOBluetooth calls this on its own notification thread.
    @objc private nonisolated func deviceConnected(
        _: IOBluetoothUserNotification,
        fromDevice device: IOBluetoothDevice
    ) {
        let name = device.name ?? "Bluetooth Device"
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.activities.publish(Activity(
                kind: .deviceConnected(name: name, symbol: Self.symbol(forName: name, minorType: nil), battery: nil),
                priority: .normal, createdAt: Date(), ttl: 4
            ))
            self.refresh()
        }
    }

    private func apply(_ scanned: [BluetoothDevice]?) {
        scanning = false
        if let scanned {
            devices = scanned
        }
    }

    private nonisolated static func scan() -> [BluetoothDevice]? {
        let result = try? Subprocess.run(
            "/usr/sbin/system_profiler", ["SPBluetoothDataType", "-json"], timeout: 8
        )
        guard let result, !result.timedOut else {
            Log.widgets.error("Bluetooth scan timed out or did not start")
            return nil
        }
        return result.status == 0 ? parse(result.output) : nil
    }

    private nonisolated static func parse(_ data: Data) -> [BluetoothDevice] {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let section = (root["SPBluetoothDataType"] as? [[String: Any]])?.first else { return [] }

        let connectedGroups = section["device_connected"] as? [[String: Any]] ?? []
        var result: [BluetoothDevice] = []

        for group in connectedGroups {
            for (name, value) in group {
                guard let props = value as? [String: Any] else { continue }
                let minor = props["device_minorType"] as? String
                result.append(BluetoothDevice(
                    id: (props["device_address"] as? String) ?? name,
                    name: name,
                    symbol: symbol(forName: name, minorType: minor),
                    batteryMain: percent(props["device_batteryLevelMain"]),
                    batteryLeft: percent(props["device_batteryLevelLeft"]),
                    batteryRight: percent(props["device_batteryLevelRight"]),
                    batteryCase: percent(props["device_batteryLevelCase"])
                ))
            }
        }
        return result
    }

    private nonisolated static func percent(_ value: Any?) -> Int? {
        guard let string = value as? String else { return nil }
        return Int(string.replacingOccurrences(of: "%", with: "").trimmingCharacters(in: .whitespaces))
    }

    private nonisolated static func symbol(forName name: String, minorType: String?) -> String {
        let lowered = (name + " " + (minorType ?? "")).lowercased()
        if lowered.contains("airpods max") {
            return "airpods.max"
        }
        if lowered.contains("airpods pro") {
            return "airpods.pro"
        }
        if lowered.contains("airpods") {
            return "airpods"
        }
        if lowered.contains("homepod") {
            return "homepod.fill"
        }
        if lowered.contains("mouse") {
            return "magicmouse.fill"
        }
        if lowered.contains("keyboard") {
            return "keyboard.fill"
        }
        if lowered.contains("headphone") || lowered.contains("buds") {
            return "headphones"
        }
        return "wave.3.right.circle.fill"
    }
}

struct BluetoothDevice: Identifiable, Equatable {
    let id: String // address or registry id
    var name: String
    var symbol: String
    var batteryMain: Int?
    var batteryLeft: Int?
    var batteryRight: Int?
    var batteryCase: Int?
}

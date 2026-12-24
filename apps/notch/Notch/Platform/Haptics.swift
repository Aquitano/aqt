import AppKit

@MainActor
enum Haptics {
    static var isEnabled = true

    static func tap(_ pattern: NSHapticFeedbackManager.FeedbackPattern = .generic) {
        guard isEnabled else { return }
        NSHapticFeedbackManager.defaultPerformer.perform(pattern, performanceTime: .now)
    }
}

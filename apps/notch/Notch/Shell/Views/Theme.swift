import SwiftUI

enum Theme {
    enum Spacing {
        static let tiny: CGFloat = 4
        static let medium: CGFloat = 12
    }

    enum Radius {
        static let card: CGFloat = 16
    }
}

extension View {
    func notchCard(
        padding: CGFloat = Theme.Spacing.medium,
        cornerRadius: CGFloat = Theme.Radius.card
    ) -> some View {
        self
            .padding(padding)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .glassEffect(.regular, in: .rect(cornerRadius: cornerRadius))
    }
}

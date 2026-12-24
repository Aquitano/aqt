import SwiftUI

/// The overlay panel is only key-capable on demand, so the editor latches the panel key while focused.
struct NoteWidgetView: View {
    @Environment(AppEnvironment.self) private var env
    @Environment(NoteManager.self) private var note
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                PixelIcon(
                    systemName: "note.text",
                    size: 15,
                    tint: .white.opacity(0.7)
                )
                Text("Note")
                    .font(.headline)
                    .foregroundStyle(.white)
                Spacer(minLength: 0)
            }

            TextEditor(text: Bindable(note).text)
                .font(.callout)
                .foregroundStyle(.white)
                .scrollContentBackground(.hidden)
                .focused($focused)
                .overlay(alignment: .topLeading) {
                    if note.text.isEmpty, !focused {
                        Text("Jot something down…")
                            .font(.callout)
                            .foregroundStyle(.white.opacity(0.35))
                            .padding(.top, 1)
                            .padding(.leading, 5)
                            .allowsHitTesting(false)
                    }
                }
        }
        .notchCard()
        .onChange(of: focused) { _, isFocused in
            if isFocused {
                env.windowController?.beginKeyInteraction(.textEditing)
            } else {
                env.windowController?.endKeyInteraction(.textEditing)
            }
        }
        .onDisappear {
            env.windowController?.endKeyInteraction(.textEditing)
        }
    }
}

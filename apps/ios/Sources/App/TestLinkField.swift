#if UI_TESTING
import SwiftUI
import UIKit

/// UI-test hook (#4301). With the `--test-link-field` launch argument, a field that hands what
/// is typed into it to the app's URL handler, above whatever screen is up — the PIN screen
/// included. A UI test cannot tap a system notification, and `XCUIApplication.open` launches
/// the app afresh, which loses the state a link is meant to be followed from. Compiled only
/// into UI_TESTING builds.
///
/// The field raises no software keyboard (#4378). Submitting a link switches screens, and
/// doing that while dismissing the keyboard can leave UIKit's keyboard animation without its
/// completion callback. XCTest counts that animation as running for the rest of the process,
/// so every later event waits out its 60 s idle timeout.
struct TestLinkField: View {
    let open: (URL) -> Void

    @State private var text = ""
    private let enabled = ProcessInfo.processInfo.arguments.contains("--test-link-field")

    var body: some View {
        if enabled {
            HStack {
                KeyboardlessField(text: $text)
                Button {
                    if let url = URL(string: text) { open(url) }
                    text = ""
                } label: {
                    Image(systemName: "arrow.right.circle")
                }
                .accessibilityIdentifier("test-link-open")
            }
            .padding(.horizontal, 16)
        }
    }
}

/// A text field that takes keyboard focus and typed text but shows no keyboard: its input
/// view is empty. SwiftUI's `TextField` has no way to say that.
private struct KeyboardlessField: UIViewRepresentable {
    @Binding var text: String

    func makeUIView(context: Context) -> UITextField {
        let field = UITextField()
        field.inputView = UIView()
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.borderStyle = .roundedRect
        field.accessibilityIdentifier = "test-link-field"
        field.addAction(
            UIAction { [text = $text] action in
                text.wrappedValue = (action.sender as? UITextField)?.text ?? ""
            },
            for: .editingChanged
        )
        return field
    }

    func updateUIView(_ field: UITextField, context: Context) {
        if field.text != text { field.text = text }
    }

    /// A `UITextField` otherwise takes all the height the stack above it offers.
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextField, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? uiView.intrinsicContentSize.width, height: uiView.intrinsicContentSize.height)
    }
}
#endif

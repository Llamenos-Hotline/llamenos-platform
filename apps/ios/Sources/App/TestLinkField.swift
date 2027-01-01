#if UI_TESTING
import SwiftUI

/// UI-test hook (#4301). With the `--test-link-field` launch argument, a field that hands what
/// is typed into it to the app's URL handler, above whatever screen is up — the PIN screen
/// included. A UI test cannot tap a system notification, and `XCUIApplication.open` launches
/// the app afresh, which loses the state a link is meant to be followed from. Compiled only
/// into UI_TESTING builds.
struct TestLinkField: View {
    let open: (URL) -> Void

    @State private var text = ""
    @FocusState private var focused: Bool
    private let enabled = ProcessInfo.processInfo.arguments.contains("--test-link-field")

    var body: some View {
        if enabled {
            HStack {
                TextField(text: $text) { EmptyView() }
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .textFieldStyle(.roundedBorder)
                    .focused($focused)
                    .accessibilityIdentifier("test-link-field")
                Button {
                    focused = false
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
#endif

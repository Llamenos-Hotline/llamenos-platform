import SwiftUI

// MARK: - LoadFailedView

/// A screen whose read failed and holds nothing to show: why, and a way to try again. Never the
/// empty state, which says there is nothing there (#4310).
struct LoadFailedView: View {
    let message: String
    let retry: () async -> Void

    var body: some View {
        ContentUnavailableView {
            Label(
                NSLocalizedString("contacts_error_title", comment: "Unable to Load"),
                systemImage: "exclamationmark.triangle"
            )
        } description: {
            Text(message)
                .accessibilityIdentifier("load-failed-message")
        } actions: {
            Button {
                Task { await retry() }
            } label: {
                Text(NSLocalizedString("retry", comment: "Retry"))
            }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("load-retry")
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("load-failed")
    }
}

// MARK: - LoadFailureSection

/// A failed re-read of a list or form that still shows what it held: a row saying so, with retry.
/// Renders nothing when the last read succeeded.
struct LoadFailureSection: View {
    let message: String?
    let retry: () async -> Void

    var body: some View {
        if let message {
            Section {
                VStack(alignment: .leading, spacing: 8) {
                    Text(message)
                        .font(.brand(.footnote))
                        .foregroundStyle(Color.brandDestructive)
                        .accessibilityIdentifier("load-failed-message")
                    Button(NSLocalizedString("retry", comment: "Retry")) {
                        Task { await retry() }
                    }
                    .accessibilityIdentifier("load-retry")
                }
            }
        }
    }
}

// MARK: - Action failure alert

extension View {
    /// Reports a failed action on the screen the admin is on (#4310). `isSuppressed` while a
    /// sheet is up: the sheet shows the message itself.
    func actionFailureAlert(_ message: Binding<String?>, isSuppressed: Bool = false) -> some View {
        onAppear { message.wrappedValue = nil }
        .alert(
            NSLocalizedString("common_error", comment: "Error"),
            isPresented: Binding(
                get: { !isSuppressed && message.wrappedValue != nil },
                set: { if !$0 { message.wrappedValue = nil } }
            )
        ) {
            Button(NSLocalizedString("common_done", comment: "Done"), role: .cancel) {
                message.wrappedValue = nil
            }
        } message: {
            Text(message.wrappedValue ?? "")
        }
    }
}

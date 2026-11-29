import SwiftUI

/// One-time explanation, shown on first unlock, that system dictation and some keyboards
/// may send what the volunteer types or says off the device (#3168).
///
/// It is a banner, not a modal: it never traps focus and never blocks text entry. It is
/// one VoiceOver container — heading, the text, then a Dismiss button — so a screen-reader
/// user hears the whole explanation and can act on it without a gesture they cannot make.
struct DictationPrivacyNoticeBanner: View {
    let onDismiss: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: "mic.slash")
                    .foregroundStyle(Color.brandAccent)
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 4) {
                    Text(NSLocalizedString("text_input_privacy_title", comment: "What you type can leave this device"))
                        .font(.subheadline.bold())
                        .accessibilityAddTraits(.isHeader)
                    Text(NSLocalizedString("text_input_privacy_message", comment: "Dictation and keyboards may send text off the device"))
                        .font(.footnote)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("dictation-notice-message")
                }
            }

            HStack {
                Spacer()
                Button(NSLocalizedString("text_input_privacy_dismiss", comment: "Got it"), action: onDismiss)
                    .font(.subheadline.bold())
                    .accessibilityIdentifier("dismiss-dictation-notice")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(Color.brandAccent.opacity(0.12))
        .accessibilityElement(children: .contain)
    }
}

#if DEBUG
#Preview("Dictation Privacy Notice") {
    VStack {
        DictationPrivacyNoticeBanner(onDismiss: {})
        Spacer()
    }
}
#endif

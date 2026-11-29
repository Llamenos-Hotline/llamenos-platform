import UIKit
import UniformTypeIdentifiers

/// The part of `UIPasteboard` the copy policy needs, so a test can see exactly what
/// was asked of the system.
protocol PasteboardWriting {
    func setItems(_ items: [[String: Any]], options: [UIPasteboard.OptionsKey: Any])
}

extension UIPasteboard: PasteboardWriting {}

/// The one way the app puts text on the system pasteboard (#3169).
///
/// Everything the app lets a user copy (a decrypted note, a transcript, an invite
/// code, a key) is sensitive, and the general pasteboard is shared: Universal Clipboard
/// hands it to the user's other devices and other apps can read it. So a copy is
/// never `UIPasteboard.general.string = ...`. It is written with
///
///  - `.localOnly`: the items stay on this device, so there is no Universal Clipboard;
///  - `.expirationDate`: the system removes the items itself at that time. That holds
///    after the app is suspended or killed, so no timer of ours has to survive.
///
/// `SensitivePasteboardTests` fails on any other pasteboard write or system copy route
/// in `Sources`.
enum SensitivePasteboard {
    /// How long a copied item stays on the pasteboard. Announced to the user.
    static let expiry: TimeInterval = 60

    /// Put `text` on the pasteboard, local-only and expiring.
    static func copy(
        _ text: String,
        to pasteboard: PasteboardWriting = UIPasteboard.general,
        now: Date = Date()
    ) {
        pasteboard.setItems(
            [[UTType.utf8PlainText.identifier: text]],
            options: [
                .localOnly: true,
                .expirationDate: now.addingTimeInterval(expiry),
            ]
        )
    }

    /// The sentence stating what was copied and how long it stays. Shown by the
    /// screen's confirmation and read out by VoiceOver.
    static func announcement(what: String? = nil) -> String {
        L10n.format(
            "clipboard_copied_expiring",
            what ?? NSLocalizedString("copied_to_clipboard", comment: "Copied to clipboard"),
            Int(expiry)
        )
    }

    /// `copy`, then tell the user (VoiceOver announces it; the returned sentence is for
    /// a visible confirmation). The announcement is the accessible form of the timeout.
    @discardableResult
    static func copyAndAnnounce(_ text: String, what: String? = nil) -> String {
        copy(text)
        let message = announcement(what: what)
        UIAccessibility.post(notification: .announcement, argument: message)
        return message
    }
}

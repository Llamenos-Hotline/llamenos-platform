import Foundation
import UIKit

/// Keeps what a volunteer types on this device (#3168).
///
/// A third-party keyboard extension sees every keystroke and can learn from it, sync it
/// and offer cloud voice typing. UIKit lets an app refuse all of them at once, so the app
/// does. System dictation has no such switch — there is no per-field or per-app API — so
/// that half of the problem is covered by `DictationPrivacyNoticeBanner` and by the MDM
/// guidance in docs/deployment/managed-device-text-input.md.
///
/// There is deliberately no setting that turns this off. Voice Control, VoiceOver, Switch
/// Control and Full Keyboard Access are system features, not keyboard extensions, and are
/// unaffected. Third-party AAC / assistive *keyboards* are blocked with the rest.
enum TextInputPrivacy {
    /// Whether the app lets an app extension of this kind load into its process.
    /// Every kind except `.keyboard` is allowed — the system's own behaviour for them
    /// is unchanged.
    static func allowsExtensionPoint(_ identifier: UIApplication.ExtensionPointIdentifier) -> Bool {
        identifier != .keyboard
    }
}

/// Remembers that the volunteer has read the one-time dictation notice.
///
/// Stored in `UserDefaults`, so a device wipe (which removes the app's persistent domain)
/// shows the notice again on the next enrolment. UI tests pre-acknowledge it with the
/// launch argument `-dictation_notice_acknowledged YES`, which `UserDefaults` reads from
/// its argument domain.
struct DictationNoticeStore {
    static let key = "dictation_notice_acknowledged"

    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    var isAcknowledged: Bool {
        defaults.bool(forKey: Self.key)
    }

    func acknowledge() {
        defaults.set(true, forKey: Self.key)
    }
}

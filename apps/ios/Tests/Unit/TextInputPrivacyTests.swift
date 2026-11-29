import XCTest
import UIKit
import Foundation
@testable import Llamenos

// MARK: - TextInputPrivacyTests (#3168)
//
// The app refuses every third-party keyboard extension. The test goes through the real
// `AppDelegate` entry point UIKit calls, not the helper behind it, so removing the
// delegate method (or flipping what it returns) fails here.

@MainActor
final class TextInputPrivacyTests: XCTestCase {

    func testAppDelegateRefusesKeyboardExtensions() {
        let delegate = AppDelegate()
        XCTAssertFalse(
            delegate.application(UIApplication.shared, shouldAllowExtensionPointIdentifier: .keyboard),
            "Third-party keyboard extensions must be refused app-wide"
        )
    }

    func testAppDelegateDoesNotRefuseOtherExtensionPoints() {
        let delegate = AppDelegate()
        // Only keyboards are refused: the system's behaviour for every other kind is unchanged.
        for raw in ["com.apple.widget-extension", "com.apple.share-services", "com.apple.fileprovider-nonui"] {
            XCTAssertTrue(
                delegate.application(
                    UIApplication.shared,
                    shouldAllowExtensionPointIdentifier: UIApplication.ExtensionPointIdentifier(rawValue: raw)
                ),
                "\(raw) must not be blocked by the keyboard policy"
            )
        }
    }

    func testDictationNoticeIsUnreadUntilAcknowledgedAndThenStaysRead() throws {
        let suite = "TextInputPrivacyTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = DictationNoticeStore(defaults: defaults)
        XCTAssertFalse(store.isAcknowledged, "A fresh device has not read the notice")

        store.acknowledge()

        XCTAssertTrue(store.isAcknowledged)
        XCTAssertTrue(
            DictationNoticeStore(defaults: defaults).isAcknowledged,
            "The acknowledgement must survive a relaunch"
        )
    }

    func testDictationNoticeKeyMatchesTheUITestLaunchArgument() {
        // BaseUITest pre-acknowledges the notice with `-dictation_notice_acknowledged YES`.
        XCTAssertEqual(DictationNoticeStore.key, "dictation_notice_acknowledged")
    }
}

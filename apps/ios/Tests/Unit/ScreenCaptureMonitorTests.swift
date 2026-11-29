import UIKit
import XCTest
@testable import Llamenos

/// #3167 (folds #2165): while the screen is captured the whole app is covered, and a
/// screenshot is recorded but never claimed as prevented.
@MainActor
final class ScreenCaptureMonitorTests: XCTestCase {

    private final class FakePresenter: CaptureShieldPresenting {
        private(set) var isShowing = false
        func setShowing(_ showing: Bool) { isShowing = showing }
    }

    private var center: NotificationCenter!
    private var presenter: FakePresenter!
    private var captured = false

    override func setUp() {
        super.setUp()
        center = NotificationCenter()
        presenter = FakePresenter()
        captured = false
    }

    private func makeMonitor() -> ScreenCaptureMonitor {
        ScreenCaptureMonitor(
            presenter: presenter,
            notificationCenter: center,
            readCaptureState: { [unowned self] in self.captured }
        )
    }

    func testNothingIsCoveredWhileTheScreenIsNotCaptured() {
        let monitor = makeMonitor()
        XCTAssertFalse(monitor.isCaptured)
        XCTAssertFalse(presenter.isShowing)
    }

    func testOverlayAppearsWhenCaptureStartsAndGoesWhenItStops() async {
        let monitor = makeMonitor()

        captured = true
        center.post(name: UIScreen.capturedDidChangeNotification, object: nil)
        let covered = await waitForCondition { presenter.isShowing }
        XCTAssertTrue(covered, "the overlay must appear while the screen is captured")
        XCTAssertTrue(monitor.isCaptured)

        captured = false
        center.post(name: UIScreen.capturedDidChangeNotification, object: nil)
        let uncovered = await waitForCondition { !presenter.isShowing }
        XCTAssertTrue(uncovered, "the overlay must lift when capture ends")
        XCTAssertFalse(monitor.isCaptured)
    }

    func testARecordingAlreadyRunningAtLaunchIsCoveredImmediately() {
        captured = true
        let monitor = makeMonitor()
        XCTAssertTrue(monitor.isCaptured)
        XCTAssertTrue(presenter.isShowing)
    }

    func testRefreshPicksUpACaptureThatPostedNoNotification() {
        let monitor = makeMonitor()
        captured = true
        monitor.refresh()
        XCTAssertTrue(presenter.isShowing)
    }

    /// VoiceOver and Switch Control do not make `UIScreen.isCaptured` true, so neither can
    /// raise the overlay: the monitor decides from that one signal and nothing else.
    func testOverlayFollowsOnlyTheCaptureSignal() async {
        let monitor = makeMonitor()
        center.post(name: UIAccessibility.voiceOverStatusDidChangeNotification, object: nil)
        center.post(name: UIAccessibility.switchControlStatusDidChangeNotification, object: nil)
        // A later capture event proves the queue has drained past the two above.
        captured = true
        center.post(name: UIScreen.capturedDidChangeNotification, object: nil)
        _ = await waitForCondition { presenter.isShowing }
        captured = false
        monitor.refresh()
        XCTAssertFalse(presenter.isShowing)
    }

    func testScreenshotIsRecordedButIsNotTreatedAsCapture() async {
        let monitor = makeMonitor()
        center.post(name: UIApplication.userDidTakeScreenshotNotification, object: nil)
        let recorded = await waitForCondition { monitor.screenshotCount == 1 }
        XCTAssertTrue(recorded)
        XCTAssertNotNil(monitor.lastScreenshotAt)
        XCTAssertFalse(monitor.isCaptured, "a screenshot is after the fact; it is not a capture state")
        XCTAssertFalse(presenter.isShowing)
    }

    /// The tests above use a fake presenter; this one drives the real one against the test
    /// host's live scenes, so a presenter that stops putting a window up fails here.
    func testTheRealPresenterCoversEverySceneAboveAlertsAndLiftsCleanly() {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        XCTAssertFalse(scenes.isEmpty, "the hosted test app must have a window scene to cover")
        func shield(in scene: UIWindowScene) -> UIWindow? {
            scene.windows.first { !$0.isHidden && $0.windowLevel > .alert }
        }
        for scene in scenes {
            XCTAssertNil(shield(in: scene), "baseline: nothing covers the app before capture")
        }

        let presenter = WindowCaptureShieldPresenter()
        presenter.setShowing(true)
        XCTAssertTrue(presenter.isShowing)
        for scene in scenes {
            let window = shield(in: scene)
            XCTAssertNotNil(window, "every scene must be covered while the screen is captured")
            XCTAssertNotNil(window?.rootViewController, "the cover must render the shield view")
        }

        presenter.setShowing(false)
        XCTAssertFalse(presenter.isShowing)
        for scene in scenes {
            XCTAssertNil(shield(in: scene), "the cover must lift when capture ends")
        }
    }

    func testTheShieldCarriesAnAccessibleExplanation() {
        let text = NSLocalizedString("capture_policy_hidden_while_captured", comment: "")
        XCTAssertNotEqual(text, "capture_policy_hidden_while_captured", "the localized string must exist")
        XCTAssertFalse(text.isEmpty)
    }
}

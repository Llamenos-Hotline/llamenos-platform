import Foundation
import Observation
import OSLog
import SwiftUI
import UIKit

// MARK: - Capture shield presentation

/// Shows and hides the cover that blanks the whole app while the screen is captured.
///
/// A protocol so the monitor's contract ("captured ⇒ the cover is up") is testable without a
/// live `UIWindowScene`; production uses ``WindowCaptureShieldPresenter``.
@MainActor
protocol CaptureShieldPresenting: AnyObject {
    var isShowing: Bool { get }
    func setShowing(_ showing: Bool)
}

/// Covers the app with a dedicated top-level `UIWindow`.
///
/// A window, not a SwiftUI `.overlay`: an overlay sits on the root view and is *under* every
/// sheet, full-screen cover and alert, all of which render decrypted content. A window above
/// `.alert` covers them all (#3167).
@MainActor
final class WindowCaptureShieldPresenter: CaptureShieldPresenting {
    private var windows: [UIWindow] = []

    var isShowing: Bool { !windows.isEmpty }

    func setShowing(_ showing: Bool) {
        if showing {
            guard windows.isEmpty else { return }
            let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            windows = scenes.map { scene in
                let window = UIWindow(windowScene: scene)
                window.windowLevel = UIWindow.Level.alert + 1
                let host = UIHostingController(rootView: CaptureShieldView())
                host.view.backgroundColor = .systemBackground
                window.rootViewController = host
                window.isHidden = false
                return window
            }
        } else {
            windows.forEach { $0.isHidden = true }
            windows.removeAll()
        }
    }
}

/// What the volunteer sees instead of the app while the screen is recorded, mirrored or shared.
///
/// It carries an accessible label saying *why* the content is hidden. It deliberately does
/// not mark itself modal: VoiceOver and Switch Control are not screen capture
/// (`UIScreen.isCaptured` is false for them), so the shield never appears for them and nothing
/// here may trap their focus.
struct CaptureShieldView: View {
    var body: some View {
        ZStack {
            Color(.systemBackground)
                .ignoresSafeArea()

            VStack(spacing: 16) {
                Image(systemName: "eye.slash.fill")
                    .font(.system(size: 48))
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)

                Text(NSLocalizedString("capture_policy_hidden_while_captured", comment: "Shown over the whole app while the screen is being recorded, mirrored or shared"))
                    .font(.title3)
                    .fontWeight(.semibold)
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 32)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(NSLocalizedString("capture_policy_hidden_while_captured", comment: ""))
        .accessibilityIdentifier("capture-shield")
    }
}

// MARK: - Monitor

/// Decrypted content must not be capturable (#3167, folds #2165).
///
/// iOS cannot block a screenshot, but it can tell the app when the screen is being captured
/// (`UIScreen.isCaptured`: screen recording, AirPlay, mirroring) — so the whole UI is covered
/// for as long as that is true. This is app-wide by construction: the monitor is created once
/// at the root, not per screen, so a screen added later is covered without opting in. There is
/// no setting to turn it off.
///
/// `userDidTakeScreenshotNotification` fires only *after* the screenshot exists. It is recorded
/// (log + counters) and is **not** a control: nothing here pretends to have prevented it.
@MainActor
@Observable
final class ScreenCaptureMonitor {
    /// Whether the screen is being recorded, mirrored or shared right now.
    private(set) var isCaptured: Bool
    /// Screenshots taken since launch. After the fact; see the type docs.
    private(set) var screenshotCount = 0
    private(set) var lastScreenshotAt: Date?

    @ObservationIgnored private let presenter: CaptureShieldPresenting
    @ObservationIgnored private let readCaptureState: @MainActor () -> Bool
    @ObservationIgnored private let observers: ObserverBag
    @ObservationIgnored private let log = Logger(subsystem: "org.llamenos.hotline", category: "ScreenCapture")

    /// `UIScreen.isCaptured` across every connected scene's screen.
    static func systemCaptureState() -> Bool {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .contains { $0.screen.isCaptured }
    }

    init(
        presenter: CaptureShieldPresenting? = nil,
        notificationCenter: NotificationCenter = .default,
        readCaptureState: @escaping @MainActor () -> Bool = ScreenCaptureMonitor.systemCaptureState
    ) {
        self.presenter = presenter ?? WindowCaptureShieldPresenter()
        self.readCaptureState = readCaptureState
        self.isCaptured = false
        self.observers = ObserverBag(center: notificationCenter)

        observers.add(UIScreen.capturedDidChangeNotification) { [weak self] in
            self?.refresh()
        }
        observers.add(UIApplication.userDidTakeScreenshotNotification) { [weak self] in
            self?.recordScreenshot()
        }
        refresh()
    }

    /// Re-read the capture state. Also called when the app becomes active: a recording that
    /// was already running at launch posts no change notification.
    func refresh() {
        let captured = readCaptureState()
        isCaptured = captured
        presenter.setShowing(captured)
    }

    private func recordScreenshot() {
        screenshotCount += 1
        lastScreenshotAt = Date()
        log.notice("screenshot taken while the app was showing content (count: \(self.screenshotCount, privacy: .public))")
    }
}

/// Removes its observers when the monitor goes away. A separate non-isolated box because a
/// main-actor class's `deinit` cannot touch its own isolated state.
private final class ObserverBag: @unchecked Sendable {
    private let center: NotificationCenter
    private var tokens: [NSObjectProtocol] = []

    init(center: NotificationCenter) {
        self.center = center
    }

    /// `handler` runs on the main queue, hence the `assumeIsolated`.
    @MainActor
    func add(_ name: Notification.Name, handler: @escaping @MainActor () -> Void) {
        let token = center.addObserver(forName: name, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { handler() }
        }
        tokens.append(token)
    }

    deinit {
        tokens.forEach(center.removeObserver)
    }
}

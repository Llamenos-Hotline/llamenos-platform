import OSLog
import SwiftUI
import UserNotifications

/// The main entry point for the Llamenos iOS app. Manages the app lifecycle,
/// injects the root `AppState` into the environment, handles background
/// lock timeout (M26: user-configurable), app-wide capture protection
/// (`ScreenCaptureMonitor`, #3167),
/// push notifications (APNs), and deep linking.
@main
struct LlamenosApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    @Environment(\.scenePhase) private var scenePhase
    @State private var hubContext: HubContext
    @State private var appState: AppState
    @State private var router = Router()
    /// Whether a finger is down anywhere in the window: banner areas hold their height while
    /// it is, so a banner landing mid-tap cannot move Lock or another control (#4065).
    @State private var pressHold = PressHold()
    /// App-wide capture protection (#3167): created once at the root so no screen has to opt in.
    @State private var captureMonitor = ScreenCaptureMonitor()

    init() {
        // Before any service exists that could perform a request: no HTTP response
        // body may ever be written to a cache on this device (#1658).
        ResponseCachePolicy.installNonCachingSharedCache()

        let largeTitleAttrs: [NSAttributedString.Key: Any] = [
            .font: UIFont(name: "DMSans-Bold", size: 34) ?? UIFont.systemFont(ofSize: 34, weight: .bold)
        ]
        let inlineTitleAttrs: [NSAttributedString.Key: Any] = [
            .font: UIFont(name: "DMSans-SemiBold", size: 17) ?? UIFont.systemFont(ofSize: 17, weight: .semibold)
        ]
        let navBarAppearance = UINavigationBarAppearance()
        navBarAppearance.configureWithDefaultBackground()
        navBarAppearance.largeTitleTextAttributes = largeTitleAttrs
        navBarAppearance.titleTextAttributes = inlineTitleAttrs

        UINavigationBar.appearance().standardAppearance = navBarAppearance
        UINavigationBar.appearance().scrollEdgeAppearance = navBarAppearance
        UINavigationBar.appearance().compactAppearance = navBarAppearance

        let ctx = HubContext()
        _hubContext = State(initialValue: ctx)
        _appState = State(initialValue: AppState(hubContext: ctx))
    }
    @State private var backgroundTimestamp: Date?

    /// M28: Whether to show the privacy overlay (app switcher / inactive state).
    @State private var showPrivacyOverlay: Bool = false

    /// M26: User-configurable auto-lock timeout. Persisted via @AppStorage (UserDefaults).
    /// Default 300s (5 minutes) — balances security with usability for volunteers mid-shift.
    @AppStorage("autoLockTimeout") private var lockTimeout: TimeInterval = 300

    var body: some Scene {
        WindowGroup {
            ZStack {
                // Force-update screen blocks the entire app
                if appState.showForceUpdate {
                    UpdateRequiredView(hubURL: appState.authService.hubURL)
                } else if appState.isDeviceWiped {
                    DeviceWipeReceiptView(reason: appState.deviceWipeReason)
                } else if appState.authStatus == .unlocked && appState.accessEnded {
                    // The server no longer accepts this device (#3945).
                    DeviceAccessEndedView()
                        .environment(appState)
                } else {
                    VStack(spacing: 0) {
                        // Every banner here arrives on its own schedule. Held at its height while
                        // a finger is down, so none can move a control under a tap (#4065).
                        VStack(spacing: 0) {
                            // Soft-update banner (dismissible)
                            if appState.showUpdateBanner {
                                UpdateBanner(onDismiss: {
                                    appState.showUpdateBanner = false
                                })
                            }

                            if let failure = appState.wakeKeyService.registrationError {
                                DeviceRegistrationBanner(message: failure)
                            }

                            if let failure = appState.permissionService.refreshFailure {
                                PermissionsRefreshBanner(failure: failure)
                            }

                            HubChainBanner(hubChain: appState.hubChainService, hubId: hubContext.activeHubId)

                            GroupKeysBanner(hubChain: appState.hubChainService, hubId: hubContext.activeHubId)

                            if appState.authStatus == .unlocked {
                                IdentitySetupBanner(deviceIdentityService: appState.deviceIdentityService)
                            }

                            if appState.authStatus == .unlocked {
                                PendingAccessBanner(
                                    apiService: appState.apiService,
                                    cryptoService: appState.cryptoService,
                                    deviceIdentityService: appState.deviceIdentityService
                                )
                            }

                            #if UI_TESTING
                            TestLateBanner()
                            #endif
                        }
                        .holdHeightWhilePressed()

                        ContentView()
                            .environment(appState)
                            .environment(router)
                            .environment(hubContext)
                    }
                }
            }
            .onAppear {
                // Defense-in-depth: verify no DEBUG code leaked into production
                BuildSafety.verifyProductionIntegrity()
                // Sync router to initial auth state (onChange only fires on subsequent changes)
                router.resetForAuthStatus(appState.authStatus)
                // Check API version compatibility on launch
                appState.checkVersionCompatibility()
                // Install crash reporting handlers and upload pending reports
                appState.crashReportingService.install()
                appState.crashReportingService.uploadPendingInBackground()
                // Register for push notifications
                requestPushNotificationPermission()
                // Inject appState and router into the delegate so it can forward push tokens and deep link
                appDelegate.appState = appState
                appDelegate.router = router
                // Initialize Linphone SIP core for VoIP call handling.
                // Now that the SDK is linked this can genuinely fail (the Core starts for
                // real); before linking it was a no-op that could not. A failure leaves the
                // app with no SIP stack, so it must not be silent — but it is not actionable
                // by the volunteer either (nothing in-app depends on it until #1203 lands),
                // so it logs rather than surfacing.
                do {
                    try appState.linphoneService.initialize(hubContext: hubContext)
                } catch {
                    // .private: this string comes from the SDK wrapper's own error
                    // formatting, so its content is not ours to promise anything about.
                    Logger(subsystem: "org.llamenos.hotline", category: "Linphone")
                        .error("Linphone Core failed to start: \(error.localizedDescription, privacy: .private)")
                }
            }
            .onOpenURL { url in
                handleDeepLink(url)
            }
            .onChange(of: scenePhase) { oldPhase, newPhase in
                // A recording already running at launch posts no change notification.
                captureMonitor.refresh()
                handleScenePhaseChange(from: oldPhase, to: newPhase)
            }
            .onChange(of: appState.authStatus) { _, newStatus in
                router.resetForAuthStatus(newStatus)
            }
            .overlay {
                // M28: Privacy overlay — hides sensitive content in app switcher
                if showPrivacyOverlay {
                    PrivacyOverlayView()
                        .transition(.opacity)
                }
            }
            .animation(.easeInOut(duration: 0.15), value: showPrivacyOverlay)
            // A lock that could not clear the keys ended the last run instead of showing the
            // app locked (#4065): say why it closed.
            .alert(
                Text(NSLocalizedString(
                    "one_tap_lock_failed_closed",
                    comment: "The app could not lock, so it closed itself to clear your keys from memory."
                )),
                isPresented: $appState.showLockFailureNotice
            ) {
                // Only the user's dismissal forgets the notice: a launch that ends before they
                // have seen it shows it again.
                Button(NSLocalizedString("common_ok", comment: "OK")) {
                    appState.dismissLockFailureNotice()
                }
                .accessibilityIdentifier("lock-failed-notice-ok")
            }
            // A wipe, logout or reset whose Keychain delete did not take: the keys remain.
            .alert(
                Text(NSLocalizedString(
                    "one_tap_wipe_incomplete",
                    comment: "The wipe did not finish; the PIN-protected keys remain. Says to unlock the device and try again, else contact an admin."
                )),
                isPresented: $appState.showWipeIncompleteNotice
            ) {
                Button(NSLocalizedString("common_ok", comment: "OK")) {}
                    .accessibilityIdentifier("wipe-incomplete-notice-ok")
            }
            // The PIN limit, or a wipe still owed, removed the identity: the PIN screen is gone,
            // so the signed-out screen says why (#4295).
            .alert(
                Text(appState.wipeNotice ?? ""),
                isPresented: Binding(
                    get: { appState.wipeNotice != nil },
                    set: { if !$0 { appState.wipeNotice = nil } }
                )
            ) {
                Button(NSLocalizedString("common_ok", comment: "OK")) {}
                    .accessibilityIdentifier("identity-wiped-notice-ok")
            }
            .environment(pressHold)
            .background(PressHoldInstaller(pressHold: pressHold))
        }
    }

    // MARK: - Push Notifications

    /// What the app asks for. UI-test builds add `.provisional`, which the system grants
    /// without presenting the springboard permission alert. That alert is answered by
    /// tapping Allow, and a correctly aimed tap on a settled alert is sometimes swallowed
    /// (#2291): it stayed up for 30s and failed the shard's first test. With provisional
    /// authorization every UI test runs the same request → granted → register path and
    /// none of them ever has an alert to dismiss.
    private static var pushAuthorizationOptions: UNAuthorizationOptions {
        #if UI_TESTING
        [.alert, .sound, .badge, .provisional]
        #else
        [.alert, .sound, .badge]
        #endif
    }

    /// Request notification authorization and register for remote notifications.
    private func requestPushNotificationPermission() {
        UNUserNotificationCenter.current().requestAuthorization(options: Self.pushAuthorizationOptions) { granted, error in
            if let error {
                return
            }
            if granted {
                DispatchQueue.main.async {
                    UIApplication.shared.registerForRemoteNotifications()
                }
            }
        }
    }

    // MARK: - Deep Linking

    /// Handle `llamenos://` deep link URLs and navigate to the appropriate screen.
    private func handleDeepLink(_ url: URL) {
        guard url.scheme == "llamenos" else { return }

        let host = url.host ?? ""
        let pathComponents = url.pathComponents.filter { $0 != "/" }
        let queryItems = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems

        switch host {
        case "hub-invite":
            // Fill the login screen's invite field, anchor and all, so the enrolment flow
            // can pick it up. Does not require authentication — a new volunteer may tap
            // this link before creating their account. The code is validated against the
            // hub when they continue, not trusted from the link (#3975).
            appState.inviteEnrollment.receive(deepLink: url)

        default:
            // All remaining destinations require a fully authenticated and unlocked session.
            guard appState.authStatus == .unlocked else { return }

            switch host {
            case "cases":
                if let caseId = pathComponents.first {
                    router.navigate(to: .caseDetail(id: caseId))
                } else {
                    router.navigate(to: .cases)
                }
            case "notes":
                if let noteId = pathComponents.first {
                    router.navigate(to: .noteDetail(id: noteId))
                } else {
                    router.navigate(to: .notes)
                }
            case "calls":
                if let callId = pathComponents.first {
                    router.navigate(to: .callDetail(id: callId))
                } else {
                    router.navigate(to: .callHistory)
                }
            case "conversations":
                if let conversationId = pathComponents.first {
                    router.navigate(to: .conversationDetail(id: conversationId))
                } else {
                    router.navigate(to: .conversations)
                }
            case "reports":
                if let reportId = pathComponents.first {
                    router.navigate(to: .reportDetail(id: reportId))
                } else {
                    router.navigate(to: .reports)
                }
            case "settings":
                router.navigate(to: .settings)
            case "admin":
                if appState.isAdmin {
                    router.navigate(to: .admin)
                }
            case "oauth":
                // llamenos://oauth/callback?status=success|error&error=<message>&csrf_state=<state>
                let status = queryItems?.first(where: { $0.name == "status" })?.value
                let errorMsg = queryItems?.first(where: { $0.name == "error" })?.value
                let csrfState = queryItems?.first(where: { $0.name == "csrf_state" })?.value
                NotificationCenter.default.post(
                    name: .llamenos_oauthCallback,
                    object: nil,
                    userInfo: [
                        "status": status ?? "error",
                        "error": errorMsg as Any,
                        "csrf_state": csrfState as Any
                    ]
                )
            default:
                break
            }
        }
    }

    // MARK: - Scene Phase Handling

    private func handleScenePhaseChange(from oldPhase: ScenePhase, to newPhase: ScenePhase) {
        switch newPhase {
        case .background:
            // Record when the app entered background for lock timeout calculation
            backgroundTimestamp = Date()
            showPrivacyOverlay = true

        case .active:
            // Check if the lock timeout has elapsed while in background
            if let timestamp = backgroundTimestamp {
                let elapsed = Date().timeIntervalSince(timestamp)
                if elapsed > lockTimeout && appState.authStatus == .unlocked {
                    appState.lockApp()
                }
            }
            backgroundTimestamp = nil
            showPrivacyOverlay = false

        case .inactive:
            // M28: Show privacy overlay when entering app switcher
            showPrivacyOverlay = true

        @unknown default:
            break
        }
    }
}

// MARK: - AppDelegate (Push Notifications)

/// UIKit-based AppDelegate for handling APNs push notification callbacks.
/// SwiftUI's `@UIApplicationDelegateAdaptor` bridges this into the app lifecycle.
final class AppDelegate: NSObject, UIApplicationDelegate {
    /// Wake type of the content-free incident push (B-INCIDENTS): `{hubId, type}` only.
    static let incidentWakeType = "incident"

    /// Injected by LlamenosApp on appear so the delegate can forward push tokens.
    var appState: AppState? {
        didSet {
            guard let appState, let token = pendingPushToken else { return }
            pendingPushToken = nil
            appState.wakeKeyService.updatePushToken(token)
        }
    }
    /// An APNs token that arrived before `appState` was injected.
    private var pendingPushToken: String?
    /// Injected by LlamenosApp on appear for notification tap → deep link navigation.
    var router: Router?

    #if DEBUG
    /// Overrides wake-payload decryption in unit tests. If set, the closure is called
    /// with the raw `encryptedHex` string and must return the decrypted JSON string (or throw).
    /// Never set this in production code.
    var payloadDecryptorForTesting: ((String) throws -> String)?
    #endif

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    /// Refuse every third-party keyboard extension, app-wide (#3168). A keyboard
    /// extension sees every keystroke and can learn from, sync or upload it; this is the
    /// one public UIKit switch that stops that. Not configurable — see `TextInputPrivacy`.
    func application(
        _ application: UIApplication,
        shouldAllowExtensionPointIdentifier extensionPointIdentifier: UIApplication.ExtensionPointIdentifier
    ) -> Bool {
        TextInputPrivacy.allowsExtensionPoint(extensionPointIdentifier)
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        let tokenHex = deviceToken.map { String(format: "%02x", $0) }.joined()
        // APNs token is sensitive — never log even a prefix in production.

        // Held until AppState is injected: the token can arrive before `onAppear` runs,
        // and APNs does not deliver it a second time.
        guard let appState else {
            pendingPushToken = tokenHex
            return
        }
        appState.wakeKeyService.updatePushToken(tokenHex)
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        // non-fatal
    }

    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        guard let appState else {
            completionHandler(.noData)
            return
        }

        // Decrypt the HPKE-encrypted wake payload if present
        guard let encryptedHex = userInfo["encrypted"] as? String else {
            completionHandler(.noData)
            return
        }

        do {
            #if DEBUG
            let decryptedJSON: String
            if let injected = payloadDecryptorForTesting {
                decryptedJSON = try injected(encryptedHex)
            } else {
                decryptedJSON = try decryptWakePayloadAuto(appState.wakeKeyService, payload: encryptedHex)
            }
            #else
            let decryptedJSON = try decryptWakePayloadAuto(appState.wakeKeyService, payload: encryptedHex)
            #endif

            // Parse the decrypted payload and post a local notification
            if let data = decryptedJSON.data(using: .utf8),
               let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               payload["type"] as? String == Self.incidentWakeType {
                // The content-free incident push (B-INCIDENTS): generic text only — no
                // category, count or hub. Its hubId is NOT copied into userInfo, so the
                // tap opens the incident view (every member hub) without switching hub.
                let content = UNMutableNotificationContent()
                content.title = NSLocalizedString("app_name", comment: "Llamenos")
                content.body = NSLocalizedString("incident_push", comment: "There is activity on your hotline that needs a look.")
                content.sound = .default
                content.userInfo["deepLinkType"] = Self.incidentWakeType
                UNUserNotificationCenter.current().add(UNNotificationRequest(
                    identifier: UUID().uuidString,
                    content: content,
                    trigger: nil
                ))
            } else if let data = decryptedJSON.data(using: .utf8),
               let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                let content = UNMutableNotificationContent()
                content.title = payload["title"] as? String
                    ?? NSLocalizedString("notification_incoming_call", comment: "Incoming Call")
                content.body = payload["body"] as? String
                    ?? NSLocalizedString("notification_call_body", comment: "A caller needs assistance")
                content.sound = .default

                if let hubId = payload["hubId"] as? String {
                    // Store hubId in notification userInfo so the TAP handler can switch
                    // UI context (userNotificationCenter(_:didReceive:)). Background push
                    // must NEVER call setActiveHub — that silently hijacks the volunteer's
                    // browsing context and breaks multi-hub operation.
                    content.userInfo["hubId"] = hubId

                    // For incoming calls, record the call→hub mapping so LinphoneService can
                    // switch context when the call is ANSWERED with the app unlocked — never
                    // on the ring.
                    if let type = payload["type"] as? String, type == "incoming_call",
                       // The push's call reference is the call's opaque pushRef, never a
                       // SIP Call-ID — LinphoneService joins it to the INVITE by header.
                       let pushRef = payload["callId"] as? String, !pushRef.isEmpty,
                       !hubId.isEmpty {
                        appState.linphoneService.handleVoipPush(pushRef: pushRef, hubId: hubId)
                    }
                }

                // Attach deep link data for navigation on tap
                if let type = payload["type"] as? String {
                    content.userInfo["deepLinkType"] = type
                }
                if let entityId = payload["entityId"] as? String {
                    content.userInfo["deepLinkEntityId"] = entityId
                }

                let request = UNNotificationRequest(
                    identifier: UUID().uuidString,
                    content: content,
                    trigger: nil
                )
                UNUserNotificationCenter.current().add(request)
            }

            completionHandler(.newData)
        } catch {
            completionHandler(.failed)
        }
    }
}

@MainActor
private func decryptWakePayloadAuto(_ service: WakeKeyService, payload: String) throws -> String {
    let trimmed = payload.trimmingCharacters(in: .whitespaces)
    return try service.decryptWakePayload(envelopeJSON: trimmed)
}

// MARK: - UNUserNotificationCenterDelegate (Notification Tap Routing)

extension AppDelegate: UNUserNotificationCenterDelegate {
    /// Called when the user taps a delivered notification while the app is foregrounded or from the lock screen.
    /// Reads `hubId` from `userInfo`, switches the active hub, then navigates to the entity.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        handleNotificationResponse(userInfo: response.notification.request.content.userInfo)
        completionHandler()
    }

    /// Routing logic for notification tap responses. Extracted for testability.
    /// Switches the active hub to match the notification's hubId, and handles deep link routing.
    ///
    /// With no identity on the device the tap only opens the app: the notification was for one
    /// that has been removed, and its hub must not become the next one's (#4295).
    func handleNotificationResponse(userInfo: [AnyHashable: Any]) {
        guard let appState, appState.authStatus != .unauthenticated else { return }
        // The incident push opens the incident view, which lists every member hub: there
        // is no hub to switch to, and none is switched.
        if userInfo["deepLinkType"] as? String == Self.incidentWakeType {
            // Presenting the view is what fetches (IncidentsView's .task).
            appState.incidentService.isIncidentViewPresented = true
            return
        }
        if let hubId = userInfo["hubId"] as? String {
            appState.hubContext.setActiveHub(hubId)
        }

        if let deepLinkType = userInfo["deepLinkType"] as? String,
           let entityId = userInfo["deepLinkEntityId"] as? String {
            Task { @MainActor in
                guard let router else { return }
                switch deepLinkType {
                case "incoming_call", "call":
                    router.navigate(to: .callDetail(id: entityId))
                case "message", "conversation":
                    router.navigate(to: .conversationDetail(id: entityId))
                case "note":
                    router.navigate(to: .noteDetail(id: entityId))
                case "report":
                    router.navigate(to: .reportDetail(id: entityId))
                case "case":
                    router.navigate(to: .caseDetail(id: entityId))
                default:
                    break
                }
            }
        }
    }

    /// Allow notifications to display as banners even when the app is in the foreground.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }
}

// MARK: - Notification Names

extension Notification.Name {
    /// Posted when an OAuth callback deep link is received (`llamenos://oauth/callback`).
    static let llamenos_oauthCallback = Notification.Name("llamenos.oauthCallback")
}

// MARK: - Privacy Overlay (M28)

/// Full-screen overlay shown when the app enters the background or app switcher.
/// Hides content in the app-switcher snapshot. It does not stop screenshots or
/// recordings; while the screen is captured `ScreenCaptureMonitor` covers the app.
private struct PrivacyOverlayView: View {
    var body: some View {
        ZStack {
            Color(.systemBackground)
                .ignoresSafeArea()

            VStack(spacing: 16) {
                Image(systemName: "lock.shield.fill")
                    .font(.system(size: 48))
                    .foregroundStyle(.secondary)

                Text(NSLocalizedString("privacy_overlay_title", comment: "Llamenos"))
                    .font(.title2)
                    .fontWeight(.semibold)
                    .foregroundStyle(.secondary)
            }
        }
        .accessibilityIdentifier("privacy-overlay")
    }
}

import Foundation
import os

// MARK: - AuthStatus

/// Top-level authentication state for the app.
enum AuthStatus: Equatable {
    /// No identity exists — show login/onboarding.
    case unauthenticated
    /// Identity exists but is locked — show PIN unlock.
    case locked
    /// Identity is loaded and device key is in memory — show dashboard.
    case unlocked
}

// MARK: - AppState

/// Root observable state container for the entire app. Holds all service instances
/// and the current auth status. Injected into the SwiftUI environment at the app root.
///
/// `@MainActor` (#1920 audit): every view reads this state on the main thread, and every
/// mutation already came from a view or an `await MainActor.run` block — except the async
/// ones. The relay consumer ran `hubActivityService.handle` on the global executor.
/// Isolating the class makes the
/// compiler hold every path to the main actor instead of relying on per-call hops.
@MainActor
@Observable
final class AppState {
    // MARK: - Services

    let hubContext: HubContext
    let cryptoService: CryptoService
    let keychainService: KeychainService
    let apiService: APIService
    let authService: AuthService
    let webSocketService: WebSocketService
    let wakeKeyService: WakeKeyService
    /// This device's sigchain identity: genesis/PUK if missing, then verification that the chain names its X-Wing key (#2496).
    let deviceIdentityService: DeviceIdentityService
    /// Hub authority chain: verify on load, anchors, alerts, the sealing gate (#2963).
    let hubChainService: HubChainService
    /// The admin-client jobs (#3133): signing pending members in, on every member hub.
    let adminJobRunner: AdminJobRunner
    /// Conversation thread keys (#2961): one per app, so the generation this device
    /// minted outlives a view, and is forgotten on lock, wipe and logout.
    let threadKeysService: ThreadKeysService
    let transcriptionService: TranscriptionService
    let crashReportingService: CrashReportingService
    let offlineQueue: OfflineQueue
    let hubActivityService: HubActivityService
    let hubMembershipService: HubMembershipService
    /// Open incidents across every member hub, behind the persistent banner (rule V).
    let incidentService: IncidentService
    let linphoneService: LinphoneService
    let wipeService: WipeService
    let permissionService: PermissionService
    let authMeLoader: AuthMeLoader
    let shiftClockService: ShiftClockService
    let inviteEnrollment: InviteEnrollmentService
    /// Notices a 401 to a signing key the server had accepted (#3945).
    let deviceAccessMonitor: DeviceAccessMonitor

    // MARK: - Auth State

    /// Current authentication status, drives top-level navigation.
    var authStatus: AuthStatus = .unauthenticated

    /// The signing key the server refused on a confirmed check (#3945), or nil.
    private(set) var refusedSigner: String?

    /// Whether the server no longer accepts the key this app signs with: the device was
    /// revoked, or its account deactivated or removed. The refusal holds only for the key
    /// it was reached for, so a new identity never inherits it.
    var accessEnded: Bool {
        guard let refusedSigner else { return false }
        return refusedSigner == cryptoService.signingPubkeyHex
    }

    /// One access check at a time: a burst of 401s from parallel requests asks once.
    private var accessCheckInFlight = false

    /// Whether the app is currently locked (background timeout or manual lock).
    /// Distinct from authStatus == .locked because it tracks the explicit "needs re-auth" state.
    var isLocked: Bool = false
    /// The last run ended while a lock was clearing the device keys (#4065, ``HardLock``): it
    /// could not clear them and closed itself, or the OS ended it mid-lock, so it may not have
    /// locked. Read at launch; the app says so until the user dismisses it
    /// (``dismissLockFailureNotice()``), and only that forgets it.
    var showLockFailureNotice: Bool = LockFailureNotice.app.isRecorded
    /// A wipe, logout or identity reset whose Keychain delete did not take, even on its
    /// retry: the PIN-encrypted keys are still on this device (#4065). Shown until dismissed.
    var showWipeIncompleteNotice: Bool = false
    /// Why the identity went, when an unlock attempt removed it (the PIN limit, or a wipe still
    /// owed). Shown over the signed-out screen until dismissed: the PIN screen that would say
    /// it is gone (#4295).
    var wipeNotice: String?

    /// The user dismissed the lock-failure notice: forget it.
    func dismissLockFailureNotice() {
        LockFailureNotice.app.clear()
        showLockFailureNotice = false
    }

    /// A wipe did not reach the Keychain. The keys are out of memory (the wipe locks), but
    /// still stored: the app shows itself locked, never wiped, and tells the user.
    func wipeDidNotComplete() {
        showWipeIncompleteNotice = true
        isLocked = true
        resolveAuthStatus()
    }

    /// The current user's role. Determines whether admin features are visible.
    /// Loaded from the server after authentication.
    var userRole: UserRole = .volunteer

    /// Whether the current user has admin privileges.
    /// Delegates to PermissionService for fine-grained PBAC.
    var isAdmin: Bool { permissionService.isAdmin }

    /// Check if the current user has a specific permission.
    func hasPermission(_ permission: String) -> Bool {
        permissionService.hasPermission(permission)
    }

    /// Total unread conversation count for the tab badge.
    var unreadConversationCount: Int = 0

    /// Whether this device has been remotely wiped. Once true, shows non-dismissable receipt.
    var isDeviceWiped: Bool = false

    /// Reason for the device wipe, passed to DeviceWipeReceiptView.
    var deviceWipeReason: String = ""

    /// Result of the on-launch version compatibility check against the server.
    var versionStatus: VersionStatus = .unknown

    /// Whether to show the force-update blocking screen.
    var showForceUpdate: Bool = false

    /// Whether to show the soft-update banner (dismissible).
    var showUpdateBanner: Bool = false

    // MARK: - WebSocket Event Listener

    /// Background task that listens for WebSocket events.
    private var eventListenerTask: Task<Void, Never>?
    /// The `/api/auth/me` refresh in flight, or waiting to retry.
    private var roleFetchTask: Task<Void, Never>?
    /// Resolves the relay endpoint from `/api/config` and connects.
    private var relayConnectTask: Task<Void, Never>?
    private let logger = Logger(subsystem: "org.llamenos.hotline", category: "Relay")

    // MARK: - Initialization

    /// `keychainService` is the app's Keychain; tests pass their own, pointing where an
    /// unfinished wipe is recorded (the Library file and the Keychain item) somewhere of their
    /// own, or making a read fail as it does on a launch while the device is locked.
    /// `sessionConfiguration` is the API client's; tests pass one that answers from a stub.
    init(
        hubContext: HubContext,
        keychainService keychain: KeychainService = KeychainService(),
        sessionConfiguration: URLSessionConfiguration = .default
    ) {
        self.hubContext = hubContext
        let crypto = CryptoService()
        let api = APIService(cryptoService: crypto, hubContext: hubContext, sessionConfiguration: sessionConfiguration)
        let accessMonitor = DeviceAccessMonitor(keychain: keychain)
        api.accessMonitor = accessMonitor
        let auth = AuthService(cryptoService: crypto, keychainService: keychain)
        let ws = WebSocketService(cryptoService: crypto)
        let wake = WakeKeyService(keychainService: keychain, cryptoService: crypto, apiService: api)
        let transcription = TranscriptionService()
        let crashReporting = CrashReportingService()
        let offline = OfflineQueue(apiService: api)
        let hubActivity = HubActivityService()
        // The answer path switches the hub only while the app is unlocked (multi-hub axiom).
        let linphone = LinphoneService(isAppUnlocked: { [crypto] in crypto.isUnlocked })
        let permission = PermissionService()

        self.cryptoService = crypto
        self.keychainService = keychain
        self.apiService = api
        self.deviceAccessMonitor = accessMonitor
        self.authService = auth
        self.webSocketService = ws
        self.wakeKeyService = wake
        self.deviceIdentityService = DeviceIdentityService(apiService: api, cryptoService: crypto, keychainService: keychain)
        self.hubChainService = HubChainService(apiService: api, cryptoService: crypto, keychainService: keychain)
        api.hubChain = self.hubChainService
        self.adminJobRunner = AdminJobRunner(hubChain: self.hubChainService, apiService: api)
        self.threadKeysService = ThreadKeysService(apiService: api, cryptoService: crypto, hubChain: self.hubChainService)
        self.transcriptionService = transcription
        self.crashReportingService = crashReporting
        self.offlineQueue = offline
        self.hubActivityService = hubActivity
        self.hubMembershipService = HubMembershipService(
            apiService: api,
            hubContext: hubContext
        )
        self.incidentService = IncidentService(apiService: api)
        self.linphoneService = linphone
        self.permissionService = permission
        let authMe = AuthMeLoader(apiService: api, permissionService: permission)
        self.authMeLoader = authMe
        self.shiftClockService = ShiftClockService(apiService: api, linphoneService: linphone)
        self.inviteEnrollment = InviteEnrollmentService(apiService: api, cryptoService: crypto)
        let wipe = WipeService(
            keychainService: keychain,
            cryptoService: crypto,
            wakeKeyService: wake,
            offlineQueue: offline,
            crashReportingService: crashReporting,
            webSocketService: ws,
            linphoneService: linphone,
            authMeLoader: authMe,
            permissionService: permission
        )
        self.wipeService = wipe
        // Every removal of the identity goes through `AuthService` to this one list (#4295).
        auth.wipe = { [weak wipe] keepingEnrolment in
            wipe?.wipeAll(keepingEnrolment: keepingEnrolment) ?? false
        }
        wipe.endSession = { [weak self] in self?.endSession() }
        // A wipe the server signed for this device runs at once (#4294).
        ws.onDeviceWipe = { [weak self] command in self?.handleDeviceWipe(reason: command.reason) }
        // The relay asks for the event keys when a frame arrives under one it lacks (#4298),
        // and follows every hub list this session reads (#4299).
        ws.refreshEventKeys = { [weak self] in await self?.refetchEventKeys() ?? false }
        hubMembershipService.onLoad = { [weak ws] hubs in ws?.syncMemberHubs(hubs.map(\.id)) }

        // Wire offline queue into API service for automatic enqueue on network errors
        api.offlineQueue = offline

        #if UI_TESTING
        // Handle launch arguments BEFORE reading persisted state
        // so --reset-keychain clears everything before we configure services
        handleLaunchArguments()
        #endif

        // Configure API base URL if stored
        if let hubURL = auth.hubURL {
            try? api.configure(hubURLString: hubURL)
            SecurityEventService.shared.configure(baseURL: api.baseURL)
        }

        // Start retrying queued security events (e.g. cert pin mismatches from a
        // previous session) as soon as the network is available. Independent of
        // auth state — a pin failure can happen before login.
        SecurityEventService.shared.startMonitoring()

        // Generate wake keypair on first launch (non-blocking)
        try? wake.ensureKeypairExists()

        // A 401 to a key the server had accepted: confirm, then ask the user to sign in.
        // Once access has ended, further 401s are expected and ask nothing.
        accessMonitor.onRefusal = { [weak self] in
            Task { @MainActor in
                guard let self, !self.accessEnded else { return }
                await self.checkDeviceAccess()
            }
        }

        // A panic or remote wipe an earlier run did not finish (its Keychain delete failed, or
        // the process ended part-way) runs again before anything can unlock (#4065). Its record
        // is read from the Keychain as well as from Library, so the keys are not left to
        // `resolveAuthStatus()` as a plain locked identity after a reinstall removed the
        // Library file (#4075). One that cannot be judged (its record, or the stored keys, cannot
        // be read: a launch while the device is locked reads the record but not the keys) is not
        // run here, so a stale record never deletes an identity created since: the unlock path
        // refuses it and reads both again.
        if keychain.owedWipe() == .owed {
            if !auth.logout() {
                logger.error("An interrupted wipe still does not clear the Keychain; the stored keys remain")
                showWipeIncompleteNotice = true
                isLocked = true
            }
        }

        // Determine initial auth state
        resolveAuthStatus()
    }

    // MARK: - Launch Arguments (Test Support)

    #if UI_TESTING
    /// Handle launch arguments for XCUITest automation.
    /// These flags let UI tests set up specific states without going through full flows.
    private func handleLaunchArguments() {
        let args = ProcessInfo.processInfo.arguments

        if args.contains("--reset-keychain") {
            keychainService.deleteAll()
            // AuthService cached hasStoredKeys/hubURL from init — reset stale values
            authService.loadPersistedState()
            // The active hub lives in UserDefaults, which survives relaunches on the
            // same simulator — without this a test inherits the previous test's hub.
            hubContext.clearActiveHub()
        }

        // Configure hub URL for API access (must come before --test-register)
        if let hubIndex = args.firstIndex(of: "--test-hub-url"),
           hubIndex + 1 < args.count {
            let hubURL = args[hubIndex + 1]
            try? apiService.configure(hubURLString: hubURL)
            try? authService.setHubURL(hubURL)
        }

        // A registering launch is not usable until the server knows this device, so it
        // stays locked (login / PIN screen) and `finishTestRegistration` unlocks it when
        // the registration lands. Unlocking here would put the main tab view on screen —
        // the signal a test waits on — before the identity or the active hub exist.
        let registering = args.contains("--test-register")

        if args.contains("--test-authenticated") {
            if args.contains("--test-volunteer-identity") {
                // Use a separate volunteer keypair (NOT the admin key)
                cryptoService.setMockVolunteerIdentity()
            } else {
                // Default: a fresh device key per launch; --test-register makes it an admin.
                cryptoService.setMockIdentity()
            }
            isLocked = registering
            // A launch that does not register is usable from here, so — standing in for
            // unlock — it loads membership here, exactly as `didUnlock` does. Without it
            // the session never asks which hubs it belongs to, and a hub that cannot be
            // reached looks like membership of no hub (#2478). A registering launch loads
            // in `finishTestRegistration`, once the server knows the device.
            if !registering {
                loadMemberHubs()
            }
        }

        if args.contains("--test-admin") {
            userRole = .admin
        }

        // Register identity with server (must come after keypair + hub URL). Asynchronous:
        // this runs inside AppState.init on the main actor, so the requests must suspend
        // rather than block — see `registerTestIdentity`.
        if registering && cryptoService.isUnlocked {
            let hubId = args.firstIndex(of: "--test-hub-id")
                .flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil }
                .flatMap { $0.isEmpty ? nil : $0 }
            let asAdmin = !args.contains("--test-volunteer-identity")
            let keepNoActiveHub = args.contains("--test-no-active-hub")
            Task { [weak self] in
                await self?.registerTestIdentity(asAdmin: asAdmin, hubId: hubId)
                self?.finishTestRegistration(keepNoActiveHub: keepNoActiveHub)
            }
        }
    }

    /// The registration landed: the session is usable from this point, so unlock it and
    /// start the session work exactly as `didUnlock` does. Unlocking is what puts the main
    /// tab view on screen, so it is the readiness signal a UI test waits on.
    private func finishTestRegistration(keepNoActiveHub: Bool) {
        // --test-no-active-hub undoes the harness's setActiveHub so a test can
        // prove the SESSION loads membership: with #1720's loader removed the
        // active hub stays nil and hub-scoped actions refuse to run.
        if keepNoActiveHub {
            hubContext.clearActiveHub()
        }
        isLocked = false
        resolveAuthStatus()
        // After successful registration, connect WebSocket and fetch role
        // so the dashboard shows "Connected" and the correct user role.
        connectWebSocketIfConfigured()
        fetchUserRole()
        // The harness stands in for unlock: the session is usable from this
        // point, so membership loads here exactly as it does in didUnlock.
        loadMemberHubs()
    }

    /// Register this launch's device identity with the test server the way an admin
    /// adds a member in production: the well-known test admin — whose signing seed
    /// BaseUITest hands the app in `XCTEST_ADMIN_SECRET`, and whose pubkey the server
    /// runs with as ADMIN_PUBKEY — creates the user through `POST /api/users`; the device
    /// then initialises its own user chain, as every unlock does; and the admin's device
    /// signs it into the test class's hub with a `role_grant` on the hub's authority
    /// chain (`TestAdminHubChain`, #3133 — the promotion path: there is no unsigned member
    /// write). That hub becomes the active hub, so hub-scoped screens browse the class's
    /// own hub.
    ///
    /// This replaces a one-shot `POST /api/auth/bootstrap`. `setMockIdentity()` makes a
    /// fresh key every launch and the test server always already has an admin, so the
    /// bootstrap answered 403 every time and every API-connected UI test ran against a
    /// server answering 401 to everything it did (#1221). The volunteer path read
    /// `XCTEST_ADMIN_SECRET`, which no test ever set, and registered the X25519
    /// encryption key where the server authenticates the Ed25519 signing key.
    ///
    /// A registration failure is fatal: an unregistered app would turn every
    /// assertion after it into an assertion about a 401 error state.
    ///
    /// `async` so a slow server (a cold first launch on a hosted shard has taken 36s to
    /// answer) leaves the main thread free. It used to wait on a semaphore from
    /// `AppState.init`, which froze the process before it could draw — XCUITest's launch
    /// then timed out snapshotting an app that never became idle.
    /// The number the test identity is registered with. `POST /api/users` refuses an empty
    /// or malformed phone (#2192), so registration must carry one the hotline could dial.
    /// 555-0100 is the NANP's reserved fictional range: it passes the server's dialable
    /// check, and no subscriber owns it, so a test server wired to a provider rings nobody.
    private static let testIdentityPhone = "+12125550100"

    private func registerTestIdentity(asAdmin: Bool, hubId: String?) async {
        guard let baseURL = apiService.baseURL else {
            fatalError("UI_TESTING: --test-register requires --test-hub-url")
        }
        guard let devicePubkey = cryptoService.signingPubkeyHex else {
            fatalError("UI_TESTING: --test-register requires --test-authenticated")
        }
        guard let adminSecretHex = ProcessInfo.processInfo.environment["XCTEST_ADMIN_SECRET"],
              !adminSecretHex.isEmpty else {
            fatalError("UI_TESTING: --test-register requires XCTEST_ADMIN_SECRET in the launch environment")
        }

        await sendAsTestAdmin(
            baseURL: baseURL,
            adminSecretHex: adminSecretHex,
            path: "/api/users",
            body: [
                "pubkey": devicePubkey,
                "name": asAdmin ? "iOS UI Test Admin" : "iOS UI Test Volunteer",
                "phone": Self.testIdentityPhone,
                "roleIds": [asAdmin ? "role-super-admin" : "role-volunteer"],
            ]
        )

        // The device's own user chain (genesis + PUK), exactly as `didUnlock` brings it up
        // to date — awaited, not in the background: this device signs hub links of its own
        // (founding a hub, signing a member in), and the crate refuses a link whose signer
        // has no chain.
        do {
            try await deviceIdentityService.ensureIdentity()
        } catch {
            fatalError("UI_TESTING: initialising this device's user chain failed: \(error)")
        }

        if let hubId {
            let bundle = asAdmin ? "role-hub-admin" : "role-volunteer"
            let base = baseURL.absoluteString
            // Blocking network calls: off the main actor.
            let failure: String? = await Task.detached {
                do {
                    try TestAdminHubChain(seedHex: adminSecretHex, baseURL: base, timeout: 60)
                        .setMemberBundles(pubkey: devicePubkey, hubId: hubId, roleIds: [bundle])
                    return nil
                } catch {
                    return "\(error)"
                }
            }.value
            if let failure {
                fatalError("UI_TESTING: the test admin could not sign this device into hub \(hubId) as \(bundle): \(failure)")
            }
            hubContext.setActiveHub(hubId)
        }
    }

    /// POST `body` to `path`, signed as the test admin. Suspends (max 60s, the budget
    /// BaseUITest gives class-hub creation) — test setup only.
    /// On a shard's first, cold launch the request has taken 36s to reach the server
    /// (run 36364790578: sent 01:22:50, timed out client-side at 30s, logged by the
    /// server at 01:23:26 and answered in 2.7s). Any non-2xx outcome is fatal (see above).
    private func sendAsTestAdmin(baseURL: URL, adminSecretHex: String, path: String, body: [String: Any]) async {
        let token: AuthToken
        do {
            token = try CryptoService.createAuthTokenStatic(secretHex: adminSecretHex, method: "POST", path: path)
        } catch {
            fatalError("UI_TESTING: could not sign \(path) as the test admin: \(error)")
        }
        var auth: [String: Any] = ["pubkey": token.pubkey, "timestamp": Int(token.timestamp), "token": token.token]
        if let nonce = token.nonce { auth["nonce"] = nonce }

        var request = URLRequest(url: baseURL.appendingPathComponent(String(path.dropFirst())))
        request.httpMethod = "POST"
        request.timeoutInterval = 60
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        // Server expects: Bearer {"pubkey":"...","timestamp":...,"token":"..."}
        guard let authJSON = try? JSONSerialization.data(withJSONObject: auth),
              let bodyJSON = try? JSONSerialization.data(withJSONObject: body) else {
            fatalError("UI_TESTING: could not encode \(path) request")
        }
        request.setValue("Bearer \(String(decoding: authJSON, as: UTF8.self))", forHTTPHeaderField: "Authorization")
        request.httpBody = bodyJSON

        let outcome: String
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) {
                outcome = "ok"
            } else if let http = response as? HTTPURLResponse {
                outcome = "HTTP \(http.statusCode) \(String(decoding: data, as: UTF8.self))"
            } else {
                outcome = "no HTTP response"
            }
        } catch {
            outcome = error.localizedDescription
        }
        if outcome != "ok" {
            fatalError("UI_TESTING: registering the test identity failed at POST \(path): \(outcome)")
        }
    }
    #endif // UI_TESTING

    // MARK: - Auth Status Resolution

    /// Determine auth status from service state. Called on init and after state transitions.
    func resolveAuthStatus() {
        if cryptoService.isUnlocked && !isLocked {
            authStatus = .unlocked
        } else if authService.hasStoredKeys {
            authStatus = .locked
        } else {
            authStatus = .unauthenticated
        }
    }

    // MARK: - Lock / Unlock

    /// Lock the app: clear device key from memory, set locked state.
    func lockApp() {
        wakeKeyService.cancelRegistration()
        cancelRoleFetch()
        threadKeysService.reset()
        hubChainService.groupKeys.reset()
        // Shown locked only once the keys are gone from memory (#4065). A lock that could not
        // clear them ends the process (HardLock) and never reaches this.
        guard authService.lock() else { return }
        isLocked = true
        authStatus = .locked
    }

    // MARK: - Device Access (#3945)

    /// The user asked to try again after access ended: re-check, and resume if the server
    /// accepts the device.
    func retryDeviceAccess() async {
        await checkDeviceAccess()
    }

    /// Ask the server, with a fresh signed `GET /api/auth/me`, whether it still accepts
    /// this device's signing key.
    ///
    /// `DeviceAccessMonitor` calls this for a 401 to a key the server had accepted. One
    /// such 401 can be a replayed token, so only a 401 here ends access. Anything else (a
    /// 2xx, a 5xx, no network) says nothing against the device and changes nothing.
    ///
    /// A locked app cannot sign, and a request it sends goes out unsigned and is refused
    /// for that reason alone. So the check runs only while unlocked, and its answer counts
    /// only if the app still signs with the same key when it lands.
    ///
    /// Ending access stops the work that retries against a refusal (the `/api/auth/me`
    /// refresh, the offline queue) and puts `DeviceAccessEndedView` over the app. The relay
    /// is left alone: the server already closed a revoked device's sockets, and a signed
    /// remote wipe sent before an account is removed must still be able to arrive. Signing
    /// in again destroys the identity, so that view asks the user first.
    func checkDeviceAccess() async {
        guard !accessCheckInFlight, cryptoService.isUnlocked,
              let signer = cryptoService.signingPubkeyHex else { return }
        accessCheckInFlight = true
        defer { accessCheckInFlight = false }

        let status: Int
        do {
            (status, _) = try await apiService.rawRequest(
                method: "GET", path: DeviceAccessMonitor.acceptingPath, body: nil
            )
        } catch {
            return
        }
        guard cryptoService.isUnlocked, cryptoService.signingPubkeyHex == signer else { return }

        switch status {
        case 401:
            guard refusedSigner != signer else { return }
            refusedSigner = signer
            cancelRoleFetch()
            offlineQueue.stopMonitoring()
        case 200...299:
            guard refusedSigner != nil else { return }
            refusedSigner = nil
            fetchUserRole()
            offlineQueue.startMonitoring()
        default:
            return
        }
    }

    /// Start the SIP Core again after the removal of an identity stopped it (#4295), so the one
    /// signing in now can register. Does nothing while it runs.
    private func restartCalling() {
        do {
            try linphoneService.restart()
        } catch {
            logger.error("The SIP Core did not start again: \(error.localizedDescription, privacy: .private)")
        }
    }

    /// Called after successful PIN/biometric unlock.
    func didUnlock() {
        isLocked = false
        authStatus = .unlocked
        restartCalling()
        connectWebSocketIfConfigured()
        fetchUserRole()
        loadMemberHubs()
        offlineQueue.startMonitoring()
        // Registration is signed, so it can only happen now (#2201).
        wakeKeyService.registerDeviceIfUnlocked()
        // Genesis/PUK if the chain is empty, then check the chain names this
        // device's X-Wing key (spec 2026-11-25 §5, #2496).
        deviceIdentityService.ensureIdentityInBackground()
        // Replay any queued operations now that we're authenticated
        Task { await offlineQueue.replay() }
        // Retry any queued security events (e.g. a cert pin mismatch seen while
        // locked or logged out) now that we're back online and unlocked.
        Task { await SecurityEventService.shared.flush() }
    }

    /// Finish enrolment once the PIN screen has created the device keys.
    ///
    /// With an invite pending, redeem it first: the server only knows this device after
    /// that, so registering its keys (`didCompleteOnboarding`) before it would be refused
    /// as an unknown user. If redemption fails the invite stays pending and the
    /// enrolment screen offers a retry; nothing here grants a role or a hub.
    func completeEnrollment() async {
        guard await inviteEnrollment.redeem() else { return }
        didCompleteOnboarding()
    }

    /// The user chose to carry on without enrolling after a failed redemption.
    func continueWithoutEnrolling() {
        inviteEnrollment.abandon()
        didCompleteOnboarding()
    }

    /// Called after successful onboarding (new identity or import + PIN set).
    func didCompleteOnboarding() {
        isLocked = false
        authStatus = .unlocked
        restartCalling()

        // Configure API with the stored hub URL
        if let hubURL = authService.hubURL {
            try? apiService.configure(hubURLString: hubURL)
            SecurityEventService.shared.configure(baseURL: apiService.baseURL)
        }

        connectWebSocketIfConfigured()
        fetchUserRole()
        loadMemberHubs()
        offlineQueue.startMonitoring()
        wakeKeyService.registerDeviceIfUnlocked()
        deviceIdentityService.ensureIdentityInBackground()
        Task { await SecurityEventService.shared.flush() }
    }

    // MARK: - Removing the Identity (#4295)

    /// Remove this device's identity and show the signed-out screen: what a logout, a panic
    /// wipe and a remote wipe all run, and the PIN limit runs through `AuthService.logout()`.
    /// Does not tell the server — use `logOut()` for a user-initiated logout.
    ///
    /// Answers whether it took. One whose Keychain delete did not is never shown as done: the
    /// app shows itself locked and says the keys remain (#4065).
    @discardableResult
    func removeIdentity() -> Bool {
        guard authService.logout() else {
            logger.error("Removing the identity did not clear the Keychain; the stored keys remain")
            wipeDidNotComplete()
            return false
        }
        isLocked = false
        resolveAuthStatus()
        return true
    }

    /// An unlock attempt removed the identity: show the signed-out screen, and why.
    func identityWasWiped(notice: String) {
        wipeNotice = notice
        isLocked = false
        resolveAuthStatus()
    }

    /// Obey a remote wipe the relay client has verified (``DeviceWipeVerifier``), then show the
    /// receipt. No receipt for a wipe that left the keys in the Keychain (#4065).
    private func handleDeviceWipe(reason: String) {
        guard removeIdentity() else { return }
        deviceWipeReason = reason
        isDeviceWiped = true
    }

    /// Stop every task that works for the signed-in user and forget what the app holds in
    /// memory about them: ``IdentityStore/session``, run by every removal of an identity.
    ///
    /// The tasks go first: an answer that lands afterwards must not refill what is reset here,
    /// set an active hub again or reconnect the relay.
    private func endSession() {
        cancelRoleFetch()
        eventListenerTask?.cancel()
        eventListenerTask = nil
        relayConnectTask?.cancel()
        relayConnectTask = nil
        membershipLoadTask?.cancel()
        membershipLoadTask = nil
        hubMembershipService.reset()
        incidentService.reset()
        hubActivityService.reset()
        deviceIdentityService.reset()
        hubChainService.reset()
        threadKeysService.reset()
        shiftClockService.reset()
        inviteEnrollment.reset()
        transcriptionService.reset()
        hubContext.clearActiveHub()
        apiService.configure(baseURL: nil)
        // After the line above, which is what makes an answer still on its way out of date.
        deviceAccessMonitor.reset()
        SecurityEventService.shared.configure(baseURL: nil)
        refusedSigner = nil
        userRole = .volunteer
        unreadConversationCount = 0
    }

    /// Stop the permission refresh. Permissions are left as they are: a locked app that
    /// is unlocked again asks afresh (`didUnlock`), and logout clears them.
    private func cancelRoleFetch() {
        roleFetchTask?.cancel()
        roleFetchTask = nil
        authMeLoader.cancel()
    }

    /// Log out: end the session on the server, then wipe local state.
    ///
    /// The server call comes first because it is signed by the device key that
    /// `removeIdentity()` destroys, and because it is what takes a user who has left
    /// off the ringing roster (#2205). A server that cannot be reached must not trap
    /// the user in the app, so the local logout proceeds regardless; the failure is
    /// logged, not swallowed.
    func logOut() async {
        do {
            try await apiService.endSession()
        } catch {
            logger.error("Logout did not reach the server; continuing locally: \(error.localizedDescription)")
        }
        removeIdentity()
    }

    // MARK: - Hub Membership

    /// In-flight membership load, so logout can cancel it before it applies.
    private var membershipLoadTask: Task<Void, Never>?

    /// Load the user's hub memberships now that the session is usable (#1720).
    ///
    /// Fires from `didUnlock` and `didCompleteOnboarding` — and from the
    /// UI_TESTING registration path — the moments a session becomes usable.
    /// Until #1720 the only hub-list call site was Settings → Hubs, so a user
    /// who never opened it had no active hub (clock-in refused with "No hub
    /// selected") and no hub keys (every E2EE payload unreadable).
    ///
    /// Non-blocking: the load is session bookkeeping, not a gate on the UI.
    func loadMemberHubs() {
        #if DEBUG
        if let handler = loadMemberHubsHandlerForTesting {
            handler()
            return
        }
        #endif
        membershipLoadTask?.cancel()
        membershipLoadTask = Task { [hubMembershipService, incidentService, adminJobRunner, cryptoService] in
            await hubMembershipService.loadMembership()
            guard !Task.isCancelled else { return }
            // Incidents from every member hub, as soon as membership is known (rule V).
            await incidentService.refreshAll(hubs: hubMembershipService.memberHubs)
            // The admin-client jobs, on every member hub (#3133). A run still going from the
            // request this one replaces is cancelled above; this one waits its turn (#4093).
            if let signer = cryptoService.signingPubkeyHex {
                await adminJobRunner.run(hubIds: hubMembershipService.memberHubs.map(\.id), signer: signer)
            }
        }
    }

    /// This user's hubs may have changed — one created, or an admin has confirmed them into
    /// one: re-read the hubs (the relay follows the list, and each chain's keys are loaded)
    /// and the permissions and event keys (#4299).
    func membershipDidChange() {
        loadMemberHubs()
        fetchUserRole()
    }

    /// A hub list was read outside the membership load (Settings → Hubs, or a hub just
    /// created). One that differs from the session's is a membership change.
    func hubsListed(_ hubs: [SharedHub]) {
        guard Set(hubs.map(\.id)) != Set(hubMembershipService.memberHubs.map(\.id)) else { return }
        membershipDidChange()
    }

    /// Ask which hubs still wait for an admin, and reload once one no longer does.
    func refreshPendingAccess() async {
        if await hubMembershipService.refreshPendingHubs() { membershipDidChange() }
    }

    /// Re-read every member hub's open incidents — when the incident view opens, which is
    /// also what tapping the content-free incident push does.
    func refreshIncidents() async {
        if !hubMembershipService.hasLoaded {
            await hubMembershipService.loadMembership()
        }
        await incidentService.refreshAll(hubs: hubMembershipService.memberHubs)
    }

    #if DEBUG
    /// Test seam: when set, replaces the membership load the session-establishment
    /// paths schedule, so a unit test can prove didUnlock / didCompleteOnboarding
    /// fire it (the behavioural half is covered through HubMembershipService).
    var loadMemberHubsHandlerForTesting: (() -> Void)?
    #endif


    // MARK: - WebSocket Connection

    /// Check API version compatibility with the server on app launch.
    /// Fetches `/api/config` and compares `minApiVersion` / `apiVersion` against the client.
    func checkVersionCompatibility() {
        Task {
            let status = await apiService.checkVersionCompatibility()
            await MainActor.run {
                self.versionStatus = status
                switch status {
                case .forceUpdate:
                    self.showForceUpdate = true
                    self.showUpdateBanner = false
                case .updateAvailable:
                    self.showForceUpdate = false
                    self.showUpdateBanner = true
                case .upToDate, .unknown:
                    self.showForceUpdate = false
                    self.showUpdateBanner = false
                }
            }
        }
    }

    /// Fetch the current user's permissions and profile from the API after authentication.
    ///
    /// Retries until the server answers (see `AuthMeLoader`). A failed request never
    /// changes what the user may do: the last known permissions stay in force and
    /// `permissionService.refreshFailure` says the refresh is pending.
    func fetchUserRole() {
        roleFetchTask?.cancel()
        roleFetchTask = Task { [weak self] in
            guard let self else { return }
            switch await authMeLoader.refresh() {
            case .cancelled:
                return
            case .denied:
                syncDisplayRole()
            case .loaded(let response):
                syncDisplayRole()

                storeEventKeys(response)
            }
        }
    }

    /// Hold the relay-event keys per (hub, epoch), for every hub this user belongs to
    /// (#2999), in Rust CryptoState. False when the answer carried none or they were refused.
    ///
    /// Locking wipes them, so an answer that lands after a lock stores nothing.
    @discardableResult
    private func storeEventKeys(_ response: AuthMeResponse) -> Bool {
        guard cryptoService.isUnlocked,
              let keys = response.serverEventKeys, !keys.isEmpty else { return false }
        do {
            try cryptoService.setServerEventKeys(keys.map {
                ServerEventKey(hubId: $0.hubID, epoch: UInt64($0.epoch), keyHex: $0.keyHex)
            })
            return true
        } catch {
            logger.error("The server's event keys were refused: \(error.localizedDescription, privacy: .private)")
            return false
        }
    }

    /// Fetch today's event keys for the relay (#4298): the server hands out the current and
    /// previous UTC day's, so a session open past midnight meets a day it holds none for.
    /// Keys only — permissions stay as `fetchUserRole` left them. A locked app cannot sign.
    private func refetchEventKeys() async -> Bool {
        guard cryptoService.isUnlocked, let signer = cryptoService.signingPubkeyHex else { return false }
        do {
            let response: AuthMeResponse = try await apiService.request(method: "GET", path: "/api/auth/me")
            // An answer that lands after the identity went stores nothing.
            guard !Task.isCancelled, cryptoService.signingPubkeyHex == signer else { return false }
            return storeEventKeys(response)
        } catch {
            logger.warning("Event key refresh failed: \(error.localizedDescription, privacy: .private)")
            return false
        }
    }

    /// Display-only role badge, derived from the permissions the server granted — never
    /// from a role's name or id. Views that gate behaviour use `hasPermission`.
    private func syncDisplayRole() {
        userRole = permissionService.isAdmin ? .admin : .volunteer
    }

    /// Relay event kinds subscribed on every member hub: call ring/update/voicemail,
    /// new message, conversation assigned, hub incident, hub keys, presence. Mirrors the desktop client.
    static let relayEventKinds = [1000, 1001, 1002, 1010, 1011, WebSocketService.kindHubIncident, WebSocketService.kindHubKeys, 20000]

    /// Connect WebSocket to the relay if a hub URL is configured.
    ///
    /// The relay endpoint is the one the server advertises in `GET /api/config`
    /// (`wsRelayUrl`), never a hard-coded suffix. Every hub the user is a member of is
    /// subscribed — not only the active hub — so a ring on any hub reaches the app
    /// (multi-hub routing axiom).
    private func connectWebSocketIfConfigured() {
        guard authService.hubURL != nil, let hubBaseURL = apiService.baseURL else { return }

        webSocketService.subscribeToMemberHubs(kinds: Self.relayEventKinds)

        // Start (or restart) the attributed-event consumer that drives per-hub activity state.
        eventListenerTask?.cancel()
        eventListenerTask = Task { [weak self] in
            guard let self else { return }
            for await attributed in webSocketService.attributedEvents {
                hubActivityService.handle(attributed)
                // Off the event loop: a ring must never wait behind an incident fetch.
                Task { await incidentService.handle(attributed) }
                // Every member hub's key doorbell re-verifies that hub (multi-hub axiom).
                if attributed.event == .hubKeys {
                    Task { await hubChainService.reload(hubId: attributed.hubId) }
                }
            }
        }

        relayConnectTask?.cancel()
        relayConnectTask = Task { [weak self] in
            guard let self else { return }
            guard let relay = await resolveRelay(hubBaseURL: hubBaseURL), !Task.isCancelled else { return }
            await webSocketService.connect(to: relay.url, serverPubkey: relay.serverPubkey)
        }
    }

    /// Fetch the server-advertised relay endpoint, and the key the server signs remote wipes
    /// with (#4294), retrying with backoff while the server is unreachable. Returns nil if the
    /// server advertises no relay, advertises one that fails the transport rule, or stays
    /// unreachable.
    private func resolveRelay(hubBaseURL: URL) async -> (url: URL, serverPubkey: String?)? {
        let maxAttempts = 5
        for attempt in 0..<maxAttempts {
            do {
                let config = try await apiService.fetchAppConfig()
                guard let url = WebSocketService.relayURL(hubBaseURL: hubBaseURL, advertised: config.wsRelayUrl) else {
                    logger.error("Relay unavailable: server advertised wsRelayUrl=\(config.wsRelayUrl ?? "nil", privacy: .public)")
                    return nil
                }
                return (url, config.serverPubkey)
            } catch {
                if Task.isCancelled { return nil }
                logger.warning("Relay config fetch failed (attempt \(attempt + 1)): \(error.localizedDescription)")
                if attempt + 1 < maxAttempts {
                    try? await Task.sleep(for: .seconds(pow(2.0, Double(attempt))))
                }
            }
        }
        return nil
    }
}

// MARK: - API Response Types

/// Response from `GET /api/auth/me`.
struct AuthMeResponse: Decodable {
    let pubkey: String
    let roles: [String]
    let permissions: [String]?
    let name: String?
    let profileCompleted: Bool?
    let onBreak: Bool?
    let callPreference: SharedCallPreference?
    /// One relay-event key per (hub, epoch), the generated protocol type (#2999).
    let serverEventKeys: [RelayEventKey]?
}

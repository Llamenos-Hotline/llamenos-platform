import Foundation
import Security
import XCTest
@testable import Llamenos

// MARK: - HubStubURLProtocol

/// The hub's API as these tests need it: it lists one hub, and answers `GET /api/auth/me` with
/// the status it is given, or holds it until told. Everything else fails at once, as a hub that
/// cannot be reached. Registered per session (protocolClasses), never globally.
private final class HubStubURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var authMeStatus: Int?
    private static var holding = false
    private static var held: [HubStubURLProtocol] = []

    static func reset() {
        lock.withLock { authMeStatus = nil; holding = false; held = [] }
    }

    /// Answer `GET /api/auth/me` with `status`, or nil for no answer at all.
    static func answerAuthMe(with status: Int?) {
        lock.withLock { authMeStatus = status }
    }

    static func holdAuthMe() {
        lock.withLock { holding = true }
    }

    static var isHolding: Bool { lock.withLock { !held.isEmpty } }

    static func releaseAuthMe(with status: Int) {
        let waiting = lock.withLock { () -> [HubStubURLProtocol] in
            defer { holding = false; held = [] }
            return held
        }
        waiting.forEach { $0.answer(status, "{}") }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        switch request.url?.path {
        case "/api/hubs":
            answer(200, #"{"hubs":[{"createdAt":"2026-01-01T00:00:00Z","createdBy":"pub001","description":null,"# +
                #""id":"hub-A","name":"Hub A","phoneNumber":null,"slug":"hub-a","status":"active","# +
                #""timezone":"UTC","updatedAt":"2026-01-01T00:00:00Z"}]}"#)
        case DeviceAccessMonitor.acceptingPath:
            let (isHeld, status) = Self.lock.withLock { () -> (Bool, Int?) in
                if Self.holding { Self.held.append(self) }
                return (Self.holding, Self.authMeStatus)
            }
            if isHeld { return }
            if let status { answer(status, "{}") } else { fail() }
        default:
            fail()
        }
    }

    override func stopLoading() {}

    private func fail() {
        client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
    }

    private func answer(_ status: Int, _ body: String) {
        let response = HTTPURLResponse(
            url: request.url!, statusCode: status, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

/// The notification center as a wipe sees it. The system's own takes nothing until the user has
/// allowed notifications, which nobody does on a test simulator.
private final class FakeNotificationCenter: NotificationClearing {
    var delivered: [String] = []
    var pending: [String] = []
    func removeAllDeliveredNotifications() { delivered = [] }
    func removeAllPendingNotificationRequests() { pending = [] }
}

/// Logout, a panic wipe, a remote wipe and the PIN limit all remove the identity through one
/// list, ``IdentityStore`` (#4295), and a remote wipe runs only when the server signed it for
/// this device (#4294).
///
/// Each path runs on the real `AppState`, over every store filled first. A new store cannot
/// slip past: a new ``IdentityStore`` case does not compile until it is filled and checked
/// below, a new service on `AppState` fails `testEveryServiceIsClassified`, and the Keychain,
/// the preferences and the app's directories are checked whole rather than by name.
@MainActor
final class IdentityRemovalTests: XCTestCase {

    private let pin = "12345678"
    private let wrongPIN = "87654321"
    private let server = RemoteWipeSigner()
    /// Nothing listens here, and nothing leaves the machine: the API is ``HubStubURLProtocol``.
    private let hubURL = "http://127.0.0.1:9"
    private let relayURL = URL(string: "ws://127.0.0.1:9/ws")!

    private var state: AppState!
    private var keychain: KeychainService!
    private var notifications: FakeNotificationCenter!
    private var previousCache: URLCache!
    /// What a path must sweep without knowing its name.
    private var sentinel = ""

    override func setUp() {
        super.setUp()
        previousCache = URLCache.shared
        sentinel = "identity-removal-\(UUID().uuidString)"
        let keychain = KeychainService()
        keychain.pendingWipe = PendingWipe(
            marker: FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0]
                .appendingPathComponent("test-pending-wipe-\(UUID().uuidString)")
        )
        keychain.pendingWipeAccount = "test-pending-wipe-\(UUID().uuidString)"
        keychain.deleteAll()
        self.keychain = keychain
        HubStubURLProtocol.reset()
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [HubStubURLProtocol.self]
        state = AppState(hubContext: HubContext(), keychainService: keychain, sessionConfiguration: config)
        notifications = FakeNotificationCenter()
        state.wipeService.notificationCenter = notifications
    }

    override func tearDown() {
        keychain.secItemDelete = { SecItemDelete($0) }
        state.removeIdentity()
        keychain.pendingWipe.clear()
        keychain.clearPendingWipeItem()
        state = nil
        keychain = nil
        notifications = nil
        HubStubURLProtocol.reset()
        URLCache.shared = previousCache
        previousCache = nil
        super.tearDown()
    }

    // MARK: - Every path clears every store

    func testLogoutClearsEveryStore() async throws {
        try await fillEveryStore()

        await state.logOut()

        try assertEveryStoreIsClear()
        XCTAssertEqual(state.authStatus, .unauthenticated)
        XCTAssertFalse(state.isDeviceWiped, "a logout is not a remote wipe")
    }

    /// The panic wipe screen's own call: unlike a logout, it never waits for the server.
    func testAPanicWipeClearsEveryStore() async throws {
        try await fillEveryStore()

        XCTAssertTrue(state.removeIdentity())

        try assertEveryStoreIsClear()
        XCTAssertEqual(state.authStatus, .unauthenticated)
    }

    func testARemoteWipeClearsEveryStoreAndShowsTheReceipt() async throws {
        try await fillEveryStore()
        let me = try XCTUnwrap(state.cryptoService.signingPubkeyHex)

        authenticateRelay()
        state.webSocketService.receiveServerMessageForTesting(
            try server.frame(target: me, ts: RemoteWipeSigner.now(), reason: "user-erasure")
        )

        try assertEveryStoreIsClear()
        XCTAssertEqual(state.authStatus, .unauthenticated)
        XCTAssertTrue(state.isDeviceWiped, "the receipt is shown")
        XCTAssertEqual(state.deviceWipeReason, "user-erasure")
    }

    /// The tenth wrong PIN. The app used to stay on the PIN screen with nothing left to unlock.
    func testThePINLimitClearsEveryStoreAndShowsTheSignedOutScreen() async throws {
        try await fillEveryStore()
        state.lockApp()
        XCTAssertEqual(state.authStatus, .locked)
        keychain.setLockoutAttempts(PINLockout.maxAttempts - 1)
        let viewModel = PINViewModel(
            mode: .unlock, authService: state.authService, keychainService: keychain,
            onWiped: { [state] in state?.identityWasWiped(notice: $0) }
        ) { XCTFail("a wrong PIN must not unlock") }

        viewModel.onPINComplete(wrongPIN)

        try assertEveryStoreIsClear()
        XCTAssertEqual(state.authStatus, .unauthenticated, "not a PIN screen with nothing to unlock")
        XCTAssertFalse(state.isLocked)
        XCTAssertNotNil(state.wipeNotice, "and the user is told why")
        XCTAssertEqual(state.wipeNotice, viewModel.errorMessage)
    }

    /// A removal whose Keychain delete fails is never shown as done, on any path, and everything
    /// else is cleared all the same (#4065).
    func testARemoteWipeThatLeavesTheKeysShowsNoReceipt() async throws {
        try await fillEveryStore()
        let me = try XCTUnwrap(state.cryptoService.signingPubkeyHex)
        keychain.secItemDelete = { _ in errSecInteractionNotAllowed }

        authenticateRelay()
        state.webSocketService.receiveServerMessageForTesting(
            try server.frame(target: me, ts: RemoteWipeSigner.now())
        )

        XCTAssertFalse(state.isDeviceWiped)
        XCTAssertTrue(state.showWipeIncompleteNotice)
        XCTAssertEqual(state.authStatus, .locked)
        XCTAssertEqual(keychain.owedWipe(), .owed, "the next launch or unlock finishes it")
        for store in IdentityStore.allCases where store != .keychain && store != .wakeKey {
            XCTAssertEqual(try leftovers(store), [], "\(store)")
        }
    }

    // MARK: - A frame the server did not sign for this device does nothing (#4294)

    func testAWipeFrameThatIsNotGenuineDoesNothing() async throws {
        try await fillEveryStore()
        let me = try XCTUnwrap(state.cryptoService.signingPubkeyHex)
        let other = String(repeating: "bb", count: 32)
        let now = RemoteWipeSigner.now()
        let refused = [
            "signed by another key": try RemoteWipeSigner().frame(target: me, ts: now),
            "aimed at another device": try server.frame(target: other, ts: now),
            "stale": try server.frame(target: me, ts: now - DeviceWipeVerifier.maxAgeMs - 60_000),
            "unsigned": #"{"type":"device:wipe","targetUserId":"\#(me)","reason":"x","ts":\#(now)}"#,
        ]
        authenticateRelay()

        for (why, frame) in refused {
            state.webSocketService.receiveServerMessageForTesting(frame)

            XCTAssertFalse(state.isDeviceWiped, why)
            XCTAssertTrue(state.cryptoService.isUnlocked, why)
            XCTAssertNotNil(try keychain.retrieve(key: KeychainKey.encryptedKeys), why)
            XCTAssertEqual(state.authStatus, .unlocked, why)
        }
    }

    /// A genuine wipe for a socket that never authenticated is not this device's.
    func testAWipeBeforeTheRelayAuthenticatesDoesNothing() async throws {
        try await fillEveryStore()
        let me = try XCTUnwrap(state.cryptoService.signingPubkeyHex)
        // The server refused the sign-in: this socket is nobody's.
        state.webSocketService.receiveServerMessageForTesting(#"{"type":"error","code":"auth_failed"}"#)

        state.webSocketService.receiveServerMessageForTesting(
            try server.frame(target: me, ts: RemoteWipeSigner.now())
        )

        XCTAssertFalse(state.isDeviceWiped)
        XCTAssertTrue(state.cryptoService.isUnlocked)
    }

    // MARK: - What was running stops

    /// The tasks an unlock starts end with the identity: the event listener lets go of its
    /// stream, and the relay that was being dialled stays closed.
    func testRemovingTheIdentityStopsTheTasksThatWorkedForIt() async throws {
        try await fillEveryStore()
        let relay = state.webSocketService
        let listening = await waitForCondition { relay.attributedListenerCountForTesting > 0 }
        XCTAssertTrue(listening, "an unlock listens for events")

        state.removeIdentity()

        let stopped = await waitForCondition { relay.attributedListenerCountForTesting == 0 }
        XCTAssertTrue(stopped, "the event listener is still running")
        XCTAssertEqual(relay.connectionState, .disconnected)

        // An authentication answer still in the socket subscribes to nothing.
        var sent: [String] = []
        relay.outboundMessageObserver = { sent.append($0) }
        relay.receiveServerMessageForTesting(#"{"type":"authenticated","hubs":["hub-A"]}"#)
        XCTAssertEqual(sent, [])
    }

    /// An access check is sent, the identity goes, and only then does the server accept the key:
    /// saved now, it would stay in the Keychain that was just emptied.
    func testAnAnswerToARequestHeldAcrossARemovalSavesNothing() async throws {
        let asked = try await holdAnAccessCheck()

        state.removeIdentity()
        HubStubURLProtocol.releaseAuthMe(with: 200)

        do {
            _ = try await asked.value
            XCTFail("the answer is for an identity that is gone")
        } catch is CancellationError {
            // expected
        }
        XCTAssertEqual(try storedAccounts(), [])
    }

    /// The same answer while the identity is here is saved, so the test above can fail.
    func testAnAnswerToAHeldRequestIsSavedWhileTheIdentityIsHere() async throws {
        let asked = try await holdAnAccessCheck()

        HubStubURLProtocol.releaseAuthMe(with: 200)

        let status = try await asked.value
        XCTAssertEqual(status, 200)
        XCTAssertTrue(try storedAccounts().contains(KeychainKey.acceptedSigningPubkey))
    }

    /// Sign in far enough to send the access check, and nothing else, and leave it unanswered.
    private func holdAnAccessCheck() async throws -> Task<Int, Error> {
        _ = try state.authService.createNewIdentity(pin: pin, enableBiometric: false)
        try state.apiService.configure(hubURLString: hubURL)
        HubStubURLProtocol.holdAuthMe()
        let asked = Task { [api = state.apiService] in
            try await api.rawRequest(method: "GET", path: DeviceAccessMonitor.acceptingPath, body: nil).0
        }
        let sent = await waitForCondition { HubStubURLProtocol.isHolding }
        XCTAssertTrue(sent, "the access check was never sent")
        return asked
    }

    /// A new identity can sign in after a removal and register for calls.
    func testAnIdentityCreatedAfterARemovalStartsClean() async throws {
        try await fillEveryStore()
        state.removeIdentity()

        _ = try state.authService.createNewIdentity(pin: pin, enableBiometric: false)
        state.didCompleteOnboarding()

        XCTAssertEqual(state.authStatus, .unlocked)
        XCTAssertNil(state.hubContext.activeHubId)
        XCTAssertEqual(state.userRole, .volunteer)
        XCTAssertEqual(state.offlineQueue.pendingCount, 0)
        XCTAssertNoThrow(
            try state.linphoneService.registerHubAccount(hubId: "hub-B", sipParams: try SipTokenFixture.token())
        )
    }

    // MARK: - No service is left unclassified

    /// Where each service `AppState` owns is cleared. A service that is not listed here may hold
    /// something of the identity that no path clears: add it to ``IdentityStore`` (or to
    /// `AppState.endSession()`), then here.
    private let classified: [String: IdentityStore?] = [
        "hubContext": .session,
        "cryptoService": .cryptoSession,
        "keychainService": .keychain,
        "apiService": .session,
        "authService": .keychain,
        "webSocketService": .relay,
        "wakeKeyService": .wakeKey,
        "deviceIdentityService": .session,
        "hubChainService": .session,
        "threadKeysService": .session,
        "transcriptionService": .session,
        "crashReportingService": .crashLogs,
        "offlineQueue": .offlineQueue,
        "hubActivityService": .session,
        "hubMembershipService": .session,
        "incidentService": .session,
        "linphoneService": .calling,
        "permissionService": .permissions,
        "authMeLoader": .permissions,
        "shiftClockService": .session,
        "inviteEnrollment": .session,
        "deviceAccessMonitor": .session,
        // Keep nothing between calls.
        "adminJobRunner": nil,
        "wipeService": nil,
    ]

    func testEveryServiceIsClassified() {
        let services = Mirror(reflecting: state!).children.compactMap(\.label)
            // `@Observable` keeps the class's own variables under an underscore.
            .filter { !$0.hasPrefix("_") && $0 != "logger" }

        XCTAssertEqual(Set(services), Set(classified.keys))
    }

    // MARK: - Filling and checking each store

    /// Sign in and put something in every store, as an app in use has.
    private func fillEveryStore() async throws {
        _ = try state.authService.createNewIdentity(pin: pin, enableBiometric: false)
        try state.authService.setHubURL(hubURL)
        try state.linphoneService.initialize(hubContext: state.hubContext)
        // The server refuses the key. Before the app starts asking who the user is, so that this
        // refusal answers nothing else.
        try state.apiService.configure(hubURLString: hubURL)
        HubStubURLProtocol.answerAuthMe(with: 401)
        await state.checkDeviceAccess()
        HubStubURLProtocol.answerAuthMe(with: nil)
        state.didCompleteOnboarding()
        await state.hubMembershipService.loadMembership()
        await state.webSocketService.connect(to: relayURL, serverPubkey: server.pubkeyHex)
        for store in IdentityStore.allCases {
            try fill(store)
            let (held, empty) = try inspect(store)
            XCTAssertNotEqual(held, [], "\(store) holds nothing, so clearing it would prove nothing")
            XCTAssertEqual(empty, [], "\(store): not filled, so its check after a removal could not fail")
        }
    }

    private func fill(_ store: IdentityStore) throws {
        switch store {
        case .session:
            state.hubContext.setActiveHub("hub-A")
            state.userRole = .admin
            state.unreadConversationCount = 3
            state.hubActivityService.handle(AttributedHubEvent(hubId: "hub-A", event: .callRing))
            state.inviteEnrollment.input = "an invite"
        case .relay:
            authenticateRelay()
            state.webSocketService.receiveServerMessageForTesting(#"{"type":"authenticated","hubs":["hub-A"]}"#)
        case .permissions:
            state.permissionService.update(permissions: ["notes:read-own"])
        case .keychain:
            try keychain.store(key: sentinel, data: Data("a key no list names".utf8))
        case .calling:
            try state.linphoneService.registerHubAccount(hubId: "hub-A", sipParams: try SipTokenFixture.token())
            state.linphoneService.handleVoipPush(pushRef: "ref", hubId: "hub-A")
        case .wakeKey:
            try WakeKeyStore(accessGroup: nil).writeKey(String(repeating: "ab", count: 32))
        case .notifications:
            notifications.delivered = ["a call on hub-A"]
            notifications.pending = ["a shift on hub-A"]
        case .offlineQueue:
            state.offlineQueue.enqueue(
                path: "/api/hubs/hub-A/notes", method: "POST", body: "{}", author: state.offlineQueue.author()
            )
        case .crashLogs:
            let crashes = Self.directory(.applicationSupportDirectory).appendingPathComponent("crashes", isDirectory: true)
            try FileManager.default.createDirectory(at: crashes, withIntermediateDirectories: true)
            try Data("crash".utf8).write(to: crashes.appendingPathComponent(sentinel))
        case .securityEvents:
            SecurityEventService.shared.report(.certPinMismatch(activePins: ["expected"], observedPins: ["observed"]))
        case .responseCache:
            URLCache.shared = URLCache(memoryCapacity: 512_000, diskCapacity: 20_000_000, directory: nil)
        case .cookies:
            let cookie = try XCTUnwrap(HTTPCookie(properties: [
                .name: sentinel, .value: "secret", .domain: "hub.example.org", .path: "/",
            ]))
            HTTPCookieStorage.shared.setCookie(cookie)
        case .files:
            for url in sentinelFiles {
                try FileManager.default.createDirectory(
                    at: url.deletingLastPathComponent(), withIntermediateDirectories: true
                )
                try Data("left behind".utf8).write(to: url)
            }
        case .preferences:
            UserDefaults.standard.set("left behind", forKey: sentinel)
        case .cryptoSession:
            break // Unlocked since the identity was created.
        }
    }

    /// What `store` still holds, by name. Empty once it is clear.
    private func leftovers(_ store: IdentityStore) throws -> [String] { try inspect(store).held }

    /// Every check on `store`, by name: those that find something, and those that find nothing.
    private func inspect(_ store: IdentityStore) throws -> (held: [String], empty: [String]) {
        var found: [String] = []
        var empty: [String] = []
        func check(_ held: Bool, _ what: String) { if held { found.append(what) } else { empty.append(what) } }
        switch store {
        case .session:
            check(state.hubContext.activeHubId != nil, "active hub")
            check(state.userRole != .volunteer, "role")
            check(state.unreadConversationCount != 0, "unread count")
            check(state.hubActivityService.state(for: "hub-A") != HubActivityState(), "hub activity")
            check(!state.inviteEnrollment.input.isEmpty, "invite")
            check(state.apiService.baseURL != nil, "hub address")
            check(state.hubMembershipService.hasLoaded, "memberships")
            // Not `accessEnded`, which is false whenever there is no key to compare.
            check(state.refusedSigner != nil, "refused key")
        case .relay:
            check(state.webSocketService.connectionState != .disconnected, "relay connection")
            check(!state.webSocketService.memberHubIds.isEmpty, "member hubs")
        case .permissions:
            check(!state.permissionService.permissions.isEmpty, "permissions")
        case .keychain:
            found = try storedAccounts()
            check(state.authService.hasStoredKeys, "the app's own record that keys are stored")
            check(state.authService.hubURL != nil, "the app's own copy of the hub address")
        case .calling:
            check(state.linphoneService.holdsIdentityForTesting, "a SIP account, credential or call")
        case .wakeKey:
            check((try? WakeKeyStore(accessGroup: nil).readKey()) != nil, "wake key")
            check(state.wakeKeyService.publicKeyHex != nil, "wake public key")
        case .notifications:
            check(!notifications.delivered.isEmpty, "delivered notifications")
            check(!notifications.pending.isEmpty, "pending notifications")
        case .offlineQueue:
            check(state.offlineQueue.pendingCount != 0, "queued writes")
            // The file, not a second queue reading it: a locked app opens no saved queue (#4296).
            check(FileManager.default.fileExists(atPath: OfflineQueue.fileURL.path), "queued writes on disk")
        case .crashLogs:
            check(!state.crashReportingService.getCrashLogs().isEmpty, "crash logs")
        case .securityEvents:
            check(!SecurityEventService.shared.getQueue().isEmpty, "certificate-pin events")
        case .responseCache:
            check(URLCache.shared.diskCapacity != 0 || URLCache.shared.memoryCapacity != 0, "a cache that stores responses")
        case .cookies:
            check(HTTPCookieStorage.shared.cookies?.isEmpty == false, "cookies")
        case .files:
            for url in sentinelFiles {
                check(FileManager.default.fileExists(atPath: url.path), url.deletingLastPathComponent().lastPathComponent)
            }
        case .preferences:
            check(UserDefaults.standard.object(forKey: sentinel) != nil, "preferences")
        case .cryptoSession:
            check(state.cryptoService.isUnlocked, "device secrets in memory")
        }
        return (found, empty)
    }

    private func assertEveryStoreIsClear(file: StaticString = #filePath, line: UInt = #line) throws {
        for store in IdentityStore.allCases {
            XCTAssertEqual(try leftovers(store), [], "\(store)", file: file, line: line)
        }
    }

    /// Every account the app's Keychain service holds, whatever it is called.
    private func storedAccounts() throws -> [String] {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "org.llamenos.hotline",
            kSecReturnAttributes as String: true,
            kSecMatchLimit as String: kSecMatchLimitAll,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return [] }
        XCTAssertEqual(status, errSecSuccess, "the Keychain could not be read, so nothing is known to be gone")
        let items = try XCTUnwrap(result as? [[String: Any]])
        return items.map { $0[kSecAttrAccount as String] as? String ?? "unnamed" }
    }

    private static func directory(_ directory: FileManager.SearchPathDirectory) -> URL {
        FileManager.default.urls(for: directory, in: .userDomainMask)[0]
    }

    private var sentinelFiles: [URL] {
        ([FileManager.default.temporaryDirectory] + [
            FileManager.SearchPathDirectory.cachesDirectory, .applicationSupportDirectory, .documentDirectory,
        ].map(Self.directory)).map { $0.appendingPathComponent(sentinel) }
    }

    /// The relay asks who this is, and the app answers with its signing key. The key a wipe must
    /// be signed for is that one.
    private func authenticateRelay() {
        state.webSocketService.receiveServerMessageForTesting(#"{"type":"challenge","nonce":"00"}"#)
    }
}

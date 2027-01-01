import Foundation
import Security
import XCTest
@testable import Llamenos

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
    /// Nothing listens here, and nothing leaves the machine: requests fail at once.
    private let hubURL = "http://127.0.0.1:9"
    private let relayURL = URL(string: "ws://127.0.0.1:9/ws")!

    private var state: AppState!
    private var keychain: KeychainService!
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
        state = AppState(hubContext: HubContext(), keychainService: keychain)
    }

    override func tearDown() {
        keychain.secItemDelete = { SecItemDelete($0) }
        state.removeIdentity()
        keychain.pendingWipe.clear()
        keychain.clearPendingWipeItem()
        state = nil
        keychain = nil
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
        // Remembers the signing key the server accepted: the Keychain holds it.
        "deviceAccessMonitor": .keychain,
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
        state.didCompleteOnboarding()
        await state.webSocketService.connect(to: relayURL, serverPubkey: server.pubkeyHex)
        for store in IdentityStore.allCases {
            try fill(store)
            XCTAssertNotEqual(try leftovers(store), [], "\(store) holds nothing, so clearing it would prove nothing")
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
        case .offlineQueue:
            state.offlineQueue.enqueue(path: "/api/hubs/hub-A/notes", method: "POST", body: "{}")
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
    private func leftovers(_ store: IdentityStore) throws -> [String] {
        var found: [String] = []
        func check(_ held: Bool, _ what: String) { if held { found.append(what) } }
        switch store {
        case .session:
            check(state.hubContext.activeHubId != nil, "active hub")
            check(state.userRole != .volunteer, "role")
            check(state.unreadConversationCount != 0, "unread count")
            check(state.hubActivityService.state(for: "hub-A") != HubActivityState(), "hub activity")
            check(!state.inviteEnrollment.input.isEmpty, "invite")
            check(state.apiService.baseURL != nil, "hub address")
            check(state.hubMembershipService.hasLoaded, "memberships")
            check(state.accessEnded, "refused key")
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
        case .offlineQueue:
            check(state.offlineQueue.pendingCount != 0, "queued writes")
            check(OfflineQueue(apiService: state.apiService).pendingCount != 0, "queued writes on disk")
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
        return found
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

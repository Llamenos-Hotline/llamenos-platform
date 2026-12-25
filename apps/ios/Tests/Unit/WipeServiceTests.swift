import Security
import XCTest
@testable import Llamenos

/// `@MainActor`: constructs `WipeService` and `WebSocketService`, which are main-actor isolated (#1920 audit).
@MainActor
final class WipeServiceTests: XCTestCase {

    private var wipeService: WipeService!
    private var keychainService: KeychainService!
    private var cryptoService: CryptoService!
    private var permissionService: PermissionService!

    /// Whatever cache was installed before this test ran.
    private var previousSharedCache: URLCache!
    private var cacheStoreDirectory: URL!

    override func setUpWithError() throws {
        try super.setUpWithError()

        // A per-test store keeps one test's cache out of another's. It sits in the
        // caches directory because that is where the app's real default store lives
        // (Caches/<bundle id>), and wipeAll() sweeps that directory: so a missing entry
        // here is proven by the sweep *and* the cache removal together. The cache removal
        // is pinned separately, on its own, by
        // testWipeAllRemovesCachedResponsesThroughTheSharedCache (#1848).
        cacheStoreDirectory = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!
            .appendingPathComponent("WipeServiceTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: cacheStoreDirectory, withIntermediateDirectories: true)

        // These tests must not inherit the cache left installed process-wide by another
        // test — `wipeAll()` deliberately leaves behind a cache that cannot store
        // anything, which would make a seeding test pass by storing nothing at all
        // (#1658).
        previousSharedCache = URLCache.shared
        URLCache.shared = Self.makeCachingCache(directory: cacheStoreDirectory)

        let keychain = KeychainService()
        keychain.pendingWipe = Self.libraryPendingWipe()
        keychain.pendingWipeAccount = Self.testPendingWipeAccount()
        let crypto = CryptoService()
        let api = APIService(cryptoService: crypto, hubContext: HubContext())
        let wake = WakeKeyService(keychainService: keychain, cryptoService: crypto, apiService: api)
        let offline = OfflineQueue(apiService: api)
        let crashReporting = CrashReportingService()
        let ws = WebSocketService(cryptoService: crypto)
        let permissions = PermissionService()

        permissionService = permissions
        keychainService = keychain
        cryptoService = crypto
        wipeService = WipeService(
            keychainService: keychain,
            cryptoService: crypto,
            wakeKeyService: wake,
            offlineQueue: offline,
            crashReportingService: crashReporting,
            webSocketService: ws,
            authMeLoader: AuthMeLoader(apiService: api, permissionService: permissions),
            permissionService: permissions
        )
    }

    override func tearDown() {
        URLCache.shared = previousSharedCache
        previousSharedCache = nil
        wipeService = nil
        keychainService = nil
        cryptoService = nil
        permissionService = nil
        cacheStoreDirectory = nil
        // URLCache writes to disk asynchronously and may still hold the store after this
        // test finishes. Leave the isolated directory in the app container rather than
        // removing it underneath a pending cache write; the test app container is disposable.
        super.tearDown()
    }

    // MARK: - wipeAll

    /// The retrying permission refresh keeps the last known set through failures; a wipe
    /// removes the keys that could ever refresh it, so the set must go with them.
    func testWipeAllDropsThePermissionsTheRefreshWasKeeping() {
        permissionService.update(permissions: ["settings:manage"])
        permissionService.recordRefreshFailure()

        wipeService.wipeAll()

        XCTAssertTrue(permissionService.permissions.isEmpty)
        XCTAssertNil(permissionService.refreshFailure)
    }

    func testWipeAllClearsUserDefaults() {
        // Populate a UserDefaults key
        let testKey = "wipeServiceTest_\(UUID().uuidString)"
        UserDefaults.standard.set("should-be-cleared", forKey: testKey)
        XCTAssertNotNil(UserDefaults.standard.string(forKey: testKey))

        wipeService.wipeAll()

        // After wiping the persistent domain, standard defaults are cleared
        XCTAssertNil(
            UserDefaults.standard.string(forKey: testKey),
            "UserDefaults should be cleared after wipeAll"
        )
    }

    /// Regression test for #1658.
    ///
    /// `wipeAll()` used to "clear" the response cache by replacing `URLCache.shared`
    /// with a fresh instance built with `diskPath: nil`. That instance inherits the
    /// *same* on-disk store, so the swap deleted nothing and performed no
    /// operation the store could order anything against. A `storeCachedResponse(_:for:)`
    /// still in flight when the wipe ran therefore landed afterwards, and the
    /// replacement served it back.
    ///
    /// The seed is deliberately *not* awaited, because an unsettled write is the
    /// condition CI fails under, and the assertion is "gone, and stays gone" rather
    /// than "gone right now" — the old single-shot `XCTAssertNil` was satisfied by the
    /// replacement's empty in-memory layer, so on idle hardware it passed for the wrong
    /// reason.
    ///
    /// Measured honestly: this form still does **not** reproduce the CI failure on an
    /// idle Mac — it passed 12/12 there with the pre-fix wipe, matching the 6 clean
    /// local runs recorded on #1658. The deterministic catcher is
    /// `testWipeAllLeavesACacheThatCannotStoreAResponse` below. What this test does buy
    /// is that it can no longer pass *or* fail for timing reasons once the wipe leaves a
    /// cache that cannot store anything: the lookup is then unconditionally nil.
    func testWipeAllClearsURLCache() {
        // Per-run-unique, so a stale entry from an earlier run cannot be read as a
        // failure of this one.
        let url = URL(string: "https://test.llamenos.org/wipe-test-\(UUID().uuidString)")!
        let request = Self.seedCachedResponse(for: url)

        wipeService.wipeAll()

        XCTAssertFalse(
            waitUntil(timeout: 2) { URLCache.shared.cachedResponse(for: request) != nil },
            """
            URL cache should be cleared after wipeAll, and stay cleared. A response \
            appearing afterwards is an in-flight write the wipe raced instead of \
            ordering against.
            """
        )
    }

    /// The cache removal itself, pinned where timing cannot blur it.
    ///
    /// #1658 was `wipeAll()` replacing `URLCache.shared` without ever asking the cache that
    /// owns the on-disk store to remove its entries. Whether a *later read* sees the entry
    /// gone cannot tell the two apart here: `wipeAll()` also sweeps the caches directory,
    /// which holds the default store, so a read-back passes through plain file cleanup
    /// whether or not the cache removal ran. And `removeAllCachedResponses()` is
    /// asynchronous on iOS: probed on a simulator, the entry was still readable from a
    /// fresh cache over the same store in 11 of 12 runs when the old instance was released
    /// straight after the call. So the contract worth asserting is the call, on the
    /// instance that was installed when the wipe began.
    func testWipeAllRemovesCachedResponsesThroughTheSharedCache() {
        let owner = RecordingURLCache(memoryCapacity: 512_000, diskCapacity: 20_000_000, directory: cacheStoreDirectory)
        URLCache.shared = owner

        wipeService.wipeAll()

        XCTAssertEqual(
            owner.removeAllCachedResponsesCalls, 1,
            "wipeAll must delete cached responses through the cache that owns the store, not just swap it for another"
        )
    }

    /// The end-to-end contract: after `wipeAll()`, a fresh cache over the store holds
    /// nothing. Reading back through a fresh cache rather than `URLCache.shared` is what
    /// the old test could not do; the entry leaves the store through the cache removal
    /// plus the caches-directory sweep, and
    /// testWipeAllRemovesCachedResponsesThroughTheSharedCache pins the first half alone.
    ///
    /// Waiting for the seeded response to be readable rules out asserting against a cache
    /// that was never populated, but it does not prove the write reached disk — in the
    /// simulator it is observable through an independent instance before that.
    func testWipeAllDeletesCachedResponsesFromTheStore() {
        let url = URL(string: "https://test.llamenos.org/wipe-store-\(UUID().uuidString)")!
        let request = Self.seedCachedResponse(for: url)

        let observer = Self.makeCachingCache(directory: cacheStoreDirectory)
        XCTAssertTrue(
            waitUntil { observer.cachedResponse(for: request) != nil },
            "the seeded response should have reached the store before the wipe — otherwise this test proves nothing"
        )

        wipeService.wipeAll()

        URLCache.shared = Self.makeCachingCache(directory: cacheStoreDirectory)
        XCTAssertNil(
            URLCache.shared.cachedResponse(for: request),
            "wipeAll must delete cached responses from the store, not hide them behind a replacement cache"
        )
    }

    // MARK: - ResponseCachePolicy (#1658)

    /// The wipe is reliable only because nothing can be cached in the first place: a
    /// write already in flight when the wipe runs has to be refused, not merely raced.
    func testInstalledSharedCacheCannotStoreAResponse() {
        ResponseCachePolicy.installNonCachingSharedCache()

        let url = URL(string: "https://test.llamenos.org/non-caching-\(UUID().uuidString)")!
        let request = Self.seedCachedResponse(for: url)

        XCTAssertFalse(
            waitUntil(timeout: 1) { URLCache.shared.cachedResponse(for: request) != nil },
            "the cache installed by ResponseCachePolicy must refuse to store a response"
        )
    }

    /// A wipe left behind a cache that cannot store anything, so a late write from an
    /// in-flight request has nowhere to land.
    func testWipeAllLeavesACacheThatCannotStoreAResponse() {
        wipeService.wipeAll()

        let url = URL(string: "https://test.llamenos.org/post-wipe-\(UUID().uuidString)")!
        let request = Self.seedCachedResponse(for: url)

        XCTAssertFalse(
            waitUntil(timeout: 1) { URLCache.shared.cachedResponse(for: request) != nil },
            "a response stored after wipeAll must not be retained — a wipe races in-flight writes otherwise"
        )
    }

    /// `URLSessionConfiguration.default.urlCache` *is* `URLCache.shared`, so a
    /// default-configured session writes hub API responses — E2EE envelopes, hub
    /// rosters, call history — into the process-wide on-disk store unless it is
    /// hardened. Asserted rather than left to a comment, because that identity being
    /// easy to miss is the whole of #1658.
    func testAPIServiceSessionDoesNotCacheResponses() {
        let config = URLSessionConfiguration.default
        XCTAssertNotNil(config.urlCache, "precondition: .default starts out with a response cache")

        _ = APIService(cryptoService: CryptoService(), hubContext: HubContext(), sessionConfiguration: config)

        XCTAssertNil(config.urlCache, "the API session must have no response cache")
        XCTAssertEqual(
            config.requestCachePolicy,
            .reloadIgnoringLocalCacheData,
            "the API session must never serve a cached response"
        )
    }

    func testWipeAllClearsCookies() {
        // Seed a cookie
        let props: [HTTPCookiePropertyKey: Any] = [
            .name: "wipetest",
            .value: "secret",
            .domain: "test.llamenos.org",
            .path: "/",
        ]
        if let cookie = HTTPCookie(properties: props) {
            HTTPCookieStorage.shared.setCookie(cookie)
        }

        wipeService.wipeAll()

        let remaining = HTTPCookieStorage.shared.cookies?.filter { $0.name == "wipetest" }
        XCTAssertTrue(
            remaining?.isEmpty ?? true,
            "Cookies should be cleared after wipeAll"
        )
    }

    func testWipeAllCleansTempDirectory() throws {
        // Create a temp file
        let tempFile = FileManager.default.temporaryDirectory.appendingPathComponent("wipe-test-\(UUID().uuidString).txt")
        try "sensitive".write(to: tempFile, atomically: true, encoding: .utf8)
        XCTAssertTrue(FileManager.default.fileExists(atPath: tempFile.path))

        wipeService.wipeAll()

        XCTAssertFalse(
            FileManager.default.fileExists(atPath: tempFile.path),
            "Temp files should be cleared after wipeAll"
        )
    }

    func testWipeAllCleansCachesDirectory() throws {
        guard let cachesDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
            XCTFail("No caches directory")
            return
        }
        let cacheFile = cachesDir.appendingPathComponent("wipe-test-\(UUID().uuidString).txt")
        try "cached-data".write(to: cacheFile, atomically: true, encoding: .utf8)
        XCTAssertTrue(FileManager.default.fileExists(atPath: cacheFile.path))

        wipeService.wipeAll()

        XCTAssertFalse(
            FileManager.default.fileExists(atPath: cacheFile.path),
            "Caches directory should be cleared after wipeAll"
        )
    }

    // MARK: - A wipe that does not take (#4065)

    /// A pending-wipe marker in Library, which a wipe never clears (unlike the temporary
    /// directory), so it survives the wipe it records, as the app's does.
    private static func libraryPendingWipe() -> PendingWipe {
        PendingWipe(
            marker: FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0]
                .appendingPathComponent("test-pending-wipe-\(UUID().uuidString)")
        )
    }

    /// A Keychain account for the record's Keychain copy that no other test, nor the app, uses.
    private static func testPendingWipeAccount() -> String {
        "test-pending-wipe-\(UUID().uuidString)"
    }

    func testAWipeWhoseKeychainDeleteFailsIsRecordedUntilItTakes() throws {
        let auth = AuthService(cryptoService: cryptoService, keychainService: keychainService)
        _ = try auth.createNewIdentity(pin: "12345678", enableBiometric: false)
        let identity = try XCTUnwrap(keychainService.identityFingerprint())
        defer {
            keychainService.secItemDelete = { SecItemDelete($0) }
            keychainService.deleteAll()
            keychainService.pendingWipe.clear()
            keychainService.clearPendingWipeItem()
        }
        keychainService.secItemDelete = { _ in errSecInteractionNotAllowed }

        XCTAssertFalse(wipeService.wipeAll(), "the wipe is not reported as done")
        XCTAssertEqual(keychainService.pendingWipe.recordedIdentity, identity, "it is recorded for the identity it was for")
        XCTAssertEqual(
            keychainService.pendingWipeItem(), .recorded(identity),
            "and in the Keychain, which a reinstall keeps"
        )
        XCTAssertEqual(keychainService.owedWipe(), .owed)

        keychainService.secItemDelete = { SecItemDelete($0) }
        XCTAssertTrue(wipeService.wipeAll())
        XCTAssertNil(keychainService.pendingWipe.recordedIdentity, "a wipe that took leaves nothing owed")
        XCTAssertEqual(keychainService.pendingWipeItem(), .absent)
    }

    /// The next launch runs an unfinished wipe again before anything can unlock.
    func testAWipeAnEarlierRunDidNotFinishIsFinishedAtLaunch() throws {
        let marker = Self.libraryPendingWipe()
        keychainService.pendingWipe = marker
        let auth = AuthService(cryptoService: cryptoService, keychainService: keychainService)
        _ = try auth.createNewIdentity(pin: "12345678", enableBiometric: false)
        cryptoService.lock()
        defer {
            keychainService.deleteAll()
            marker.clear()
            keychainService.clearPendingWipeItem()
        }
        marker.record(identity: try XCTUnwrap(keychainService.identityFingerprint()))

        let state = AppState(hubContext: HubContext(), keychainService: keychainService)

        XCTAssertNil(try keychainService.retrieve(key: KeychainKey.encryptedKeys), "the keys are destroyed at launch")
        XCTAssertNil(marker.recordedIdentity)
        XCTAssertEqual(state.authStatus, .unauthenticated)
        XCTAssertFalse(state.showWipeIncompleteNotice)
    }

    /// Deleting and reinstalling the app removes the marker file in Library, but the Keychain
    /// keeps the keys and the record's Keychain copy (#4075). The first launch after the
    /// reinstall must finish the wipe, not leave `resolveAuthStatus()` to show the keys as a
    /// locked identity the PIN unlocks.
    func testAWipeOwedBeforeAReinstallIsFinishedAtTheFirstLaunchAfterIt() throws {
        let auth = AuthService(cryptoService: cryptoService, keychainService: keychainService)
        _ = try auth.createNewIdentity(pin: "12345678", enableBiometric: false)
        cryptoService.lock()
        let emptyLibrary = Self.libraryPendingWipe()
        keychainService.pendingWipe = emptyLibrary
        defer {
            keychainService.deleteAll()
            emptyLibrary.clear()
            keychainService.clearPendingWipeItem()
        }
        XCTAssertTrue(keychainService.recordPendingWipeItem(identity: try XCTUnwrap(keychainService.identityFingerprint())))
        XCTAssertNil(emptyLibrary.recordedIdentity, "the reinstall left no marker file")

        let state = AppState(hubContext: HubContext(), keychainService: keychainService)

        XCTAssertNil(try keychainService.retrieve(key: KeychainKey.encryptedKeys), "the keys are destroyed at launch")
        XCTAssertEqual(keychainService.pendingWipeItem(), .absent)
        XCTAssertEqual(state.authStatus, .unauthenticated, "not a locked identity the PIN would unlock")
        XCTAssertFalse(state.authService.hasStoredKeys)
        XCTAssertFalse(state.showWipeIncompleteNotice)
    }

    /// A wipe of an earlier identity took, but both removals of its record failed; a new
    /// identity has been created since. A launch while the device is locked reads the record
    /// (readable after the first unlock) but not the keys: it must delete nothing. Once the
    /// keys read, the record names another identity than the one stored and is dropped.
    func testAStaleRecordBesideKeysThatCannotBeReadIsNotActedOnAtLaunch() throws {
        let auth = AuthService(cryptoService: cryptoService, keychainService: keychainService)
        _ = try auth.createNewIdentity(pin: "12345678", enableBiometric: false)
        cryptoService.lock()
        let identity = try XCTUnwrap(keychainService.identityFingerprint())
        let marker = Self.libraryPendingWipe()
        keychainService.pendingWipe = marker
        defer {
            keychainService.secItemCopyMatching = { SecItemCopyMatching($0, $1) }
            keychainService.deleteAll()
            marker.clear()
            keychainService.clearPendingWipeItem()
        }
        let wiped = "the identity a wipe took"
        XCTAssertTrue(marker.record(identity: wiped))
        XCTAssertTrue(keychainService.recordPendingWipeItem(identity: wiped))
        // The device is locked: the app's own items, the keys among them, cannot be read.
        keychainService.secItemCopyMatching = { query, result in
            let service = (query as NSDictionary)[kSecAttrService as String] as? String
            if service != KeychainService.pendingWipeService { return errSecInteractionNotAllowed }
            return SecItemCopyMatching(query, result)
        }
        XCTAssertEqual(keychainService.owedWipe(), .undetermined)

        let state = AppState(hubContext: HubContext(), keychainService: keychainService)

        keychainService.secItemCopyMatching = { SecItemCopyMatching($0, $1) }
        XCTAssertEqual(keychainService.identityFingerprint(), identity, "the launch deleted nothing")
        XCTAssertFalse(state.showWipeIncompleteNotice)
        // The device unlocks: the keys are another identity's, so the record is stale.
        XCTAssertEqual(keychainService.owedWipe(), .notOwed)
        XCTAssertNil(marker.recordedIdentity, "the stale record is dropped")
        XCTAssertEqual(keychainService.pendingWipeItem(), .absent)
        XCTAssertEqual(keychainService.identityFingerprint(), identity, "the identity is left alone")
    }

    /// A wipe owed for the identity stored here, met by a launch while the device is locked:
    /// the record reads, the keys do not, so the launch deletes nothing. The unlock that
    /// follows reads them and finishes the wipe through `wipeAll()`, the complete path (#4075):
    /// the keys, the wake key the notification extension reads, the wake key's in-memory state
    /// and the files a wipe clears are all gone.
    func testAWipeALockedLaunchCouldNotJudgeIsFinishedCompletelyAtUnlock() throws {
        let pin = "12345678"
        let auth = AuthService(cryptoService: cryptoService, keychainService: keychainService)
        _ = try auth.createNewIdentity(pin: pin, enableBiometric: false)
        cryptoService.lock()
        let identity = try XCTUnwrap(keychainService.identityFingerprint())
        // The wake key's own service and account, in the default access group.
        let wakeKey = WakeKeyStore(accessGroup: nil)
        try wakeKey.writeKey(String(repeating: "cd", count: 32))
        let documents = try XCTUnwrap(FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first)
        let leftover = documents.appendingPathComponent("test-wipe-leftover-\(UUID().uuidString)")
        try Data("left by the identity a wipe was for".utf8).write(to: leftover)
        defer {
            keychainService.secItemCopyMatching = { SecItemCopyMatching($0, $1) }
            keychainService.deleteAll()
            wakeKey.deleteKey()
            try? FileManager.default.removeItem(at: leftover)
            keychainService.pendingWipe.clear()
            keychainService.clearPendingWipeItem()
        }
        XCTAssertTrue(keychainService.pendingWipe.record(identity: identity))
        XCTAssertTrue(keychainService.recordPendingWipeItem(identity: identity))
        // The device is locked: the app's own items, the keys among them, cannot be read.
        keychainService.secItemCopyMatching = { query, result in
            let service = (query as NSDictionary)[kSecAttrService as String] as? String
            if service != KeychainService.pendingWipeService { return errSecInteractionNotAllowed }
            return SecItemCopyMatching(query, result)
        }

        let state = AppState(hubContext: HubContext(), keychainService: keychainService)

        // The device unlocks.
        keychainService.secItemCopyMatching = { SecItemCopyMatching($0, $1) }
        XCTAssertEqual(keychainService.identityFingerprint(), identity, "the locked launch deleted nothing")
        XCTAssertTrue(FileManager.default.fileExists(atPath: leftover.path))
        XCTAssertNoThrow(try wakeKey.readKey())
        XCTAssertEqual(keychainService.owedWipe(), .owed, "and the wipe is still owed")

        XCTAssertThrowsError(try state.authService.unlockWithPIN(pin), "the unlock finishes the wipe") { error in
            XCTAssertEqual(error as? AuthError, .noStoredKeys)
        }

        XCTAssertFalse(state.cryptoService.isUnlocked)
        XCTAssertNil(try keychainService.retrieve(key: KeychainKey.encryptedKeys), "the keys are destroyed")
        XCTAssertThrowsError(try wakeKey.readKey(), "the wake key is destroyed") { error in
            XCTAssertEqual(error as? WakeKeyReadError, .missing)
        }
        XCTAssertNil(state.wakeKeyService.publicKeyHex, "the wake key's in-memory state is dropped")
        XCTAssertFalse(FileManager.default.fileExists(atPath: leftover.path), "the files a wipe clears are gone")
        XCTAssertNil(keychainService.pendingWipe.recordedIdentity, "a wipe that took leaves nothing owed")
        XCTAssertEqual(keychainService.pendingWipeItem(), .absent)
        XCTAssertFalse(state.authService.hasStoredKeys)
    }

    /// The lock-failure notice an earlier run left is not erased by the wipe this run finishes
    /// for it (#4075): the wipe clears Application Support, so the notice lives in Library.
    func testALockFailureNoticeAnEarlierRunLeftSurvivesTheWipe() {
        let notice = LockFailureNotice.app
        let wasRecorded = notice.isRecorded
        notice.record()
        defer { if !wasRecorded { notice.clear() } }
        cryptoService.lockFailureNotice = notice

        wipeService.wipeAll()

        XCTAssertTrue(notice.isRecorded, "the user has not dismissed it, so it is still shown")
    }

    /// Neither the notice nor the wipe record sits in a directory a wipe clears.
    func testTheNoticeAndTheWipeRecordLiveWhereAWipeNeverClears() {
        let library = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0]
            .standardizedFileURL
        XCTAssertEqual(LockFailureNotice.app.marker.deletingLastPathComponent().standardizedFileURL, library)
        XCTAssertEqual(PendingWipe.app.marker.deletingLastPathComponent().standardizedFileURL, library)
    }

    /// The stuck-wipe message says what to do next (#4075): unlock the device and try again,
    /// otherwise contact an admin. It never says to uninstall: on iOS that leaves the Keychain,
    /// and the keys, behind.
    func testTheStuckWipeMessageSaysWhatToDoNext() throws {
        let english = try XCTUnwrap(
            Bundle.main.path(forResource: "en", ofType: "lproj").flatMap { Bundle(path: $0) }
        )
        let message = english.localizedString(forKey: "one_tap_wipe_incomplete", value: nil, table: nil)

        XCTAssertTrue(message.contains("Unlock your device"), message)
        XCTAssertTrue(message.contains("contact your admin"), message)
        XCTAssertFalse(message.lowercased().contains("uninstall"), message)
        XCTAssertEqual(AuthError.wipeOutstanding.errorDescription, NSLocalizedString("one_tap_wipe_incomplete", comment: ""))
    }

    // MARK: - logout

    func testLogoutPreservesUserDefaults() {
        let testKey = "wipeServiceLogoutTest_\(UUID().uuidString)"
        UserDefaults.standard.set("should-remain", forKey: testKey)

        wipeService.logout()

        XCTAssertEqual(
            UserDefaults.standard.string(forKey: testKey),
            "should-remain",
            "UserDefaults should NOT be cleared on logout"
        )

        // Clean up
        UserDefaults.standard.removeObject(forKey: testKey)
    }

    func testLogoutPreservesURLCache() {
        let url = URL(string: "https://test.llamenos.org/logout-test-\(UUID().uuidString)")!
        let request = Self.seedCachedResponse(for: url)

        // The seed is asynchronous; wait for it rather than racing it in the other
        // direction and failing a wipe-preservation assertion for the wrong reason.
        XCTAssertTrue(
            waitUntil { URLCache.shared.cachedResponse(for: request) != nil },
            "the seeded response should be readable before logout"
        )

        wipeService.logout()

        XCTAssertNotNil(
            URLCache.shared.cachedResponse(for: request),
            "URL cache should NOT be cleared on logout"
        )

        // Clean up
        URLCache.shared.removeCachedResponse(for: request)
    }

    func testLogoutPreservesTempFiles() throws {
        let tempFile = FileManager.default.temporaryDirectory.appendingPathComponent("logout-test-\(UUID().uuidString).txt")
        try "data".write(to: tempFile, atomically: true, encoding: .utf8)

        wipeService.logout()

        XCTAssertTrue(
            FileManager.default.fileExists(atPath: tempFile.path),
            "Temp files should NOT be cleared on logout"
        )

        // Clean up
        try? FileManager.default.removeItem(at: tempFile)
    }

    // MARK: - Helpers

    /// A cache that really stores responses in the supplied on-disk store.
    private static func makeCachingCache(directory: URL) -> URLCache {
        URLCache(memoryCapacity: 512_000, diskCapacity: 20_000_000, directory: directory)
    }

    /// Store a small response for `url` in `URLCache.shared` and return its request.
    @discardableResult
    private static func seedCachedResponse(for url: URL) -> URLRequest {
        let request = URLRequest(url: url)
        let response = URLResponse(
            url: url,
            mimeType: "text/plain",
            expectedContentLength: 5,
            textEncodingName: nil
        )
        let cachedResponse = CachedURLResponse(response: response, data: "hello".data(using: .utf8)!)
        URLCache.shared.storeCachedResponse(cachedResponse, for: request)
        return request
    }

    /// Wait until `condition` holds, or the timeout expires.
    ///
    /// `URLCache.storeCachedResponse(_:for:)` is asynchronous, so a test that seeds the
    /// cache and asserts in the next statement asserts against a cache that may still
    /// be empty. That is how #1658 stayed hidden on fast hardware for so long.
    private func waitUntil(timeout: TimeInterval = 5, _ condition: @escaping () -> Bool) -> Bool {
        let expectation = XCTNSPredicateExpectation(
            predicate: NSPredicate { _, _ in condition() }, object: nil
        )
        if XCTWaiter().wait(for: [expectation], timeout: timeout) == .completed { return true }
        return condition()
    }
}

/// A cache that counts `removeAllCachedResponses()` calls, so a test can assert that the
/// wipe asked the instance owning the store to delete — a fact no read-back can establish
/// while the removal is asynchronous and the caches directory is swept anyway.
private final class RecordingURLCache: URLCache, @unchecked Sendable {
    private(set) var removeAllCachedResponsesCalls = 0

    override func removeAllCachedResponses() {
        removeAllCachedResponsesCalls += 1
        super.removeAllCachedResponses()
    }
}

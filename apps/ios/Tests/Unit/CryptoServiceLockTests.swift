import Foundation
import Security
import Testing
@testable import Llamenos

/// A lock never lets the app show itself locked unless the native session cleared its device
/// keys (#4065). A clear that did not take is tried once more; if the keys are still there,
/// the process ends instead, and the next launch tells the user why it closed.
///
/// Only the call that ends the process is replaced (and the notice's file is put somewhere
/// temporary), so the record-before-the-native-call ordering checked here is the app's.
@Suite("Lock that cannot clear the keys")
struct CryptoServiceLockTests {

    /// A native session whose clear takes on the `clearsOn`-th attempt (never, if nil).
    private final class FakeSession {
        var unlocked = true
        var clears = 0
        var processEnds = 0
        /// Whether the notice was on disk when the native clear was entered, each time.
        var recordedDuringClear: [Bool] = []
        /// Whether the notice was on disk when the process ended.
        var recordedAtEnd: Bool?
        let clearsOn: Int?
        init(clearsOn: Int?) { self.clearsOn = clearsOn }
    }

    private func service(_ session: FakeSession, notice: LockFailureNotice) -> CryptoService {
        let service = CryptoService()
        service.lockFailureNotice = notice
        service.clearNativeSession = {
            session.recordedDuringClear.append(notice.isRecorded)
            session.clears += 1
            if let on = session.clearsOn, session.clears >= on { session.unlocked = false }
        }
        service.nativeSessionIsUnlocked = { session.unlocked }
        service.endProcess = {
            session.processEnds += 1
            session.recordedAtEnd = notice.isRecorded
        }
        return service
    }

    private func temporaryNotice() -> LockFailureNotice {
        LockFailureNotice(
            marker: FileManager.default.temporaryDirectory
                .appendingPathComponent(UUID().uuidString, isDirectory: true)
                .appendingPathComponent("lock-failure-notice")
        )
    }

    @Test func aClearThatNeverTakesIsNeverReportedLockedAndTheUserIsTold() {
        let session = FakeSession(clearsOn: nil)
        let notice = temporaryNotice()

        let locked = service(session, notice: notice).lock()

        #expect(!locked, "the app must not show itself locked while the keys may be in memory")
        #expect(session.clears == 2, "the clear is tried once more")
        #expect(session.processEnds == 1, "the process is ended instead")
        #expect(session.recordedAtEnd == true, "the notice is on disk before the process ends")
        #expect(notice.isRecorded, "the next launch says why the app closed")
    }

    /// A Rust panic inside the native clear traps in the binding, and no line after the call
    /// runs: the notice must already be on disk when the call is entered.
    @Test func theNoticeIsRecordedBeforeTheNativeClearIsEntered() {
        let session = FakeSession(clearsOn: nil)
        let notice = temporaryNotice()

        service(session, notice: notice).lock()

        #expect(session.recordedDuringClear == [true, true])
    }

    @Test func aClearThatTakesOnTheRetryLocksAndLeavesNothingToTell() {
        let session = FakeSession(clearsOn: 2)
        let notice = temporaryNotice()

        #expect(service(session, notice: notice).lock())
        #expect(session.clears == 2)
        #expect(session.processEnds == 0)
        #expect(session.recordedDuringClear == [true, true], "recorded ahead of the call even when it succeeds")
        #expect(!notice.isRecorded, "cleared once the lock took")
    }

    @Test func aClearThatTakesLocksWithNoRetry() {
        let session = FakeSession(clearsOn: 1)
        let notice = temporaryNotice()

        #expect(service(session, notice: notice).lock())
        #expect(session.clears == 1)
        #expect(session.processEnds == 0)
        #expect(!notice.isRecorded)
    }

    @Test func aLockThatTakesKeepsANoticeFromAnEarlierRunTheUserHasNotSeen() {
        let session = FakeSession(clearsOn: 1)
        let notice = temporaryNotice()
        notice.record()

        #expect(service(session, notice: notice).lock())
        #expect(notice.isRecorded, "only the user's dismissal forgets it")
    }

    @Test func readingTheNoticeForgetsNothingAndDismissingItDoes() {
        let notice = temporaryNotice()
        notice.record()

        #expect(notice.isRecorded)
        #expect(notice.isRecorded, "a launch that ends before the user has seen it shows it again")
        notice.clear()
        #expect(!notice.isRecorded)
    }
}

/// A wipe or logout whose Keychain delete does not take is retried once and never reported as
/// done (#4065). The real `KeychainService` runs; only `SecItemDelete` is replaced.
@Suite("Keychain delete that does not take")
struct KeychainDeleteFailureTests {

    /// A `SecItemDelete` that fails until the `succeedsOn`-th call (never, if nil).
    private final class FakeDelete {
        var calls = 0
        let succeedsOn: Int?
        init(succeedsOn: Int?) { self.succeedsOn = succeedsOn }
    }

    private func keychain(_ fake: FakeDelete) -> KeychainService {
        let keychain = KeychainService()
        keychain.secItemDelete = { _ in
            fake.calls += 1
            if let on = fake.succeedsOn, fake.calls >= on { return errSecSuccess }
            return errSecInteractionNotAllowed
        }
        return keychain
    }

    @Test func aWipeThatNeverTakesIsRetriedOnceAndReported() {
        let fake = FakeDelete(succeedsOn: nil)

        #expect(!keychain(fake).deleteAll())
        #expect(fake.calls == 2)
    }

    @Test func aDeleteThatTakesOnTheRetryIsDone() {
        let fake = FakeDelete(succeedsOn: 2)

        #expect(keychain(fake).delete(key: KeychainKey.encryptedKeys))
        #expect(fake.calls == 2)
    }

    @Test func aDeleteThatFindsNothingIsDone() {
        let keychain = KeychainService()
        var calls = 0
        keychain.secItemDelete = { _ in
            calls += 1
            return errSecItemNotFound
        }

        #expect(keychain.delete(key: KeychainKey.encryptedKeys))
        #expect(calls == 1)
    }
}

/// `AppState` never shows the app locked, logged out or wiped when the step that would make
/// it so did not happen (#4065).
@MainActor
@Suite("App state after a lock or logout that did not take")
struct AppStateSecurityFailureTests {

    private func appState() -> AppState {
        let state = AppState(hubContext: HubContext())
        state.cryptoService.lockFailureNotice = LockFailureNotice(
            marker: FileManager.default.temporaryDirectory
                .appendingPathComponent(UUID().uuidString, isDirectory: true)
                .appendingPathComponent("lock-failure-notice")
        )
        return state
    }

    @Test func lockAppIsNeverShownLockedWhenTheNativeClearFails() {
        let state = appState()
        var processEnds = 0
        state.cryptoService.clearNativeSession = {}
        state.cryptoService.nativeSessionIsUnlocked = { true }
        state.cryptoService.endProcess = { processEnds += 1 }
        state.authStatus = .unlocked

        state.lockApp()

        #expect(state.authStatus != .locked, "the keys may still be in memory")
        #expect(!state.isLocked)
        #expect(processEnds == 1, "the process is ended instead")
        #expect(state.cryptoService.lockFailureNotice.isRecorded, "and the next launch says why")
    }

    @Test func lockAppLocksWhenTheNativeClearTakes() {
        let state = appState()
        var unlocked = true
        state.cryptoService.clearNativeSession = { unlocked = false }
        state.cryptoService.nativeSessionIsUnlocked = { unlocked }
        state.cryptoService.endProcess = { Issue.record("a lock that took must not end the process") }
        state.authStatus = .unlocked

        state.lockApp()

        #expect(state.authStatus == .locked)
        #expect(state.isLocked)
    }

    @Test func aLogoutWhoseKeychainDeleteFailsIsNotShownLoggedOutAndTheUserIsTold() {
        let state = appState()
        state.keychainService.secItemDelete = { _ in errSecInteractionNotAllowed }

        state.didLogout()

        #expect(state.showWipeIncompleteNotice, "the user is told the keys remain")
        #expect(state.authStatus == .locked, "the keys are still stored: locked, not logged out")
        #expect(state.authService.hasStoredKeys)
    }
}

/// A PIN-lockout wipe whose Keychain delete does not take must never give the guesses back
/// (#4065): while it is outstanding, every unlock is refused, the right PIN included, and the
/// wipe is retried instead.
@MainActor
@Suite("PIN lockout wipe that does not take")
struct LockoutWipeFailureTests {

    @Test func theRightPinIsRefusedWhileALockoutWipeIsOutstanding() throws {
        let pin = "12345678"
        let crypto = CryptoService()
        crypto.lockFailureNotice = LockFailureNotice(
            marker: FileManager.default.temporaryDirectory
                .appendingPathComponent(UUID().uuidString, isDirectory: true)
                .appendingPathComponent("lock-failure-notice")
        )
        let keychain = KeychainService()
        let auth = AuthService(cryptoService: crypto, keychainService: keychain)
        _ = try auth.createNewIdentity(pin: pin, enableBiometric: false)
        crypto.lock()
        defer {
            keychain.secItemDelete = { SecItemDelete($0) }
            auth.logout()
            keychain.clearLockoutState()
        }
        // The attempt limit was reached, and from here on the Keychain refuses to delete.
        keychain.setLockoutAttempts(PINLockout.maxAttempts)
        keychain.secItemDelete = { _ in errSecInteractionNotAllowed }
        var unlocked = false
        let viewModel = PINViewModel(mode: .unlock, authService: auth, keychainService: keychain) {
            unlocked = true
        }

        viewModel.onPINComplete(pin)

        #expect(!unlocked, "the right PIN must not unlock keys a lockout wipe was meant to destroy")
        #expect(!crypto.isUnlocked)
        #expect(viewModel.errorMessage == NSLocalizedString("one_tap_wipe_incomplete", comment: ""))
        #expect(keychain.getLockoutAttempts() >= PINLockout.maxAttempts, "the attempt counter is kept")
        #expect(try keychain.retrieve(key: KeychainKey.encryptedKeys) != nil, "the keys are still stored, as it says")
    }
}

/// A panic or remote wipe whose Keychain delete does not take must never leave keys an admin
/// or the user ordered destroyed unlockable (#4065). A marker, bound to the identity it was
/// for, refuses every unlock and retries the delete; a marker for another identity is left
/// from a wipe that took, and never touches an identity created since.
@MainActor
@Suite("Panic or remote wipe that does not take")
struct PendingWipeTests {

    private let pin = "12345678"

    private func services() -> (CryptoService, KeychainService, AuthService) {
        let crypto = CryptoService()
        crypto.lockFailureNotice = LockFailureNotice(
            marker: FileManager.default.temporaryDirectory
                .appendingPathComponent(UUID().uuidString, isDirectory: true)
                .appendingPathComponent("lock-failure-notice")
        )
        let keychain = KeychainService()
        keychain.pendingWipe = PendingWipe(
            marker: FileManager.default.temporaryDirectory
                .appendingPathComponent(UUID().uuidString, isDirectory: true)
                .appendingPathComponent("pending-wipe")
        )
        return (crypto, keychain, AuthService(cryptoService: crypto, keychainService: keychain))
    }

    @Test func theRightPinIsRefusedWhileAWipeIsOutstandingAndTheNextAttemptFinishesIt() throws {
        let (crypto, keychain, auth) = services()
        _ = try auth.createNewIdentity(pin: pin, enableBiometric: false)
        crypto.lock()
        defer {
            keychain.secItemDelete = { SecItemDelete($0) }
            auth.logout()
            keychain.clearLockoutState()
            keychain.pendingWipe.clear()
        }
        keychain.secItemDelete = { _ in errSecInteractionNotAllowed }
        #expect(!keychain.deleteAllForWipe(), "the wipe's Keychain delete fails")
        var unlocked = false
        let viewModel = PINViewModel(mode: .unlock, authService: auth, keychainService: keychain) {
            unlocked = true
        }

        viewModel.onPINComplete(pin)

        #expect(!unlocked, "the right PIN must not unlock keys a wipe was meant to destroy")
        #expect(!crypto.isUnlocked)
        #expect(viewModel.errorMessage == NSLocalizedString("one_tap_wipe_incomplete", comment: ""))
        #expect(keychain.getLockoutAttempts() == 0, "a refusal is not a wrong guess")
        #expect(throws: AuthError.self, "the service refuses too") { try auth.unlockWithPIN(pin) }
        #expect(!crypto.isUnlocked)

        // The Keychain deletes again: the next attempt finishes the wipe instead of unlocking.
        keychain.secItemDelete = { SecItemDelete($0) }
        var wiped = false
        let next = PINViewModel(
            mode: .unlock, authService: auth, keychainService: keychain, onWiped: { wiped = true }
        ) { unlocked = true }

        next.onPINComplete(pin)

        #expect(wiped)
        #expect(!unlocked)
        #expect(try keychain.retrieve(key: KeychainKey.encryptedKeys) == nil)
        #expect(!auth.hasStoredKeys)
        #expect(keychain.pendingWipe.recordedIdentity == nil)
    }

    /// New keys never go in beside what an owed wipe was meant to destroy: the wipe runs first,
    /// and while it fails, no identity is created.
    @Test func noIdentityIsCreatedWhileAnOwedWipeStillFails() throws {
        let (crypto, keychain, auth) = services()
        _ = try auth.createNewIdentity(pin: pin, enableBiometric: false)
        let identityA = keychain.identityFingerprint()
        crypto.lock()
        defer {
            keychain.secItemDelete = { SecItemDelete($0) }
            auth.logout()
            keychain.pendingWipe.clear()
        }
        keychain.secItemDelete = { _ in errSecInteractionNotAllowed }
        #expect(!keychain.deleteAllForWipe())

        #expect(throws: AuthError.self) { try auth.createNewIdentity(pin: pin, enableBiometric: false) }
        #expect(keychain.identityFingerprint() == identityA, "A's keys are untouched, and still owed")
        #expect(keychain.wipeIsOutstanding())
    }

    /// A Keychain that cannot be read cannot tell the identity a wipe was for from another:
    /// the wipe stays owed, and the marker is kept.
    @Test func anUnreadableKeychainNeverDropsAnOutstandingWipe() {
        let (_, keychain, _) = services()
        defer { keychain.pendingWipe.clear() }
        keychain.pendingWipe.record(identity: "the identity a wipe was for")
        keychain.secItemCopyMatching = { _, _ in errSecInteractionNotAllowed }

        #expect(keychain.wipeIsOutstanding())
        #expect(keychain.pendingWipe.recordedIdentity == "the identity a wipe was for")
    }

    /// A wipe of identity A took, but its marker's removal did not reach the disk. Creating
    /// identity B first re-runs the owed delete (nothing is stored yet, so it destroys nothing
    /// of B's) and clears the marker. If that removal does not reach the disk either, A's
    /// marker sits beside B: B must still unlock, and the marker is dropped.
    @Test func aMarkerLeftByAWipeThatTookNeverTouchesAnIdentityCreatedSince() throws {
        let (crypto, keychain, auth) = services()
        _ = try auth.createNewIdentity(pin: pin, enableBiometric: false)
        let identityA = try #require(keychain.identityFingerprint())
        #expect(identityA != KeychainService.noIdentity)
        crypto.lock()
        defer {
            auth.logout()
            keychain.pendingWipe.clear()
        }
        #expect(keychain.deleteAllForWipe(), "A is wiped")
        keychain.pendingWipe.record(identity: identityA)
        auth.loadPersistedState()

        _ = try auth.createNewIdentity(pin: pin, enableBiometric: false)
        crypto.lock()
        let identityB = try #require(keychain.identityFingerprint())
        #expect(identityB != identityA)
        #expect(identityB != KeychainService.noIdentity, "B's keys are stored")
        #expect(
            keychain.pendingWipe.recordedIdentity == nil,
            "creating B finished the owed delete before storing B's keys, and cleared A's marker"
        )

        // That removal did not reach the disk either: A's marker is beside B.
        keychain.pendingWipe.record(identity: identityA)
        #expect(keychain.pendingWipe.recordedIdentity == identityA)

        #expect(!keychain.wipeIsOutstanding())
        #expect(keychain.identityFingerprint() == identityB, "B is left alone")
        #expect(keychain.pendingWipe.recordedIdentity == nil, "the stale marker is dropped")
        try auth.unlockWithPIN(pin)
        #expect(crypto.isUnlocked, "identity B survives and unlocks")
        #expect(try keychain.retrieve(key: KeychainKey.encryptedKeys) != nil)
    }
}

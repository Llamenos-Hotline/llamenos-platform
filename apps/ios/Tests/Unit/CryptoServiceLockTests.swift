import Foundation
import Testing
@testable import Llamenos

/// A lock never lets the app show itself locked unless the native session cleared its device
/// keys (#4065). A clear that did not take is tried once more; if the keys are still there,
/// the process ends instead, and the next launch tells the user why it closed.
@Suite("Lock that cannot clear the keys")
struct CryptoServiceLockTests {

    /// A native session whose clear takes on the `clearsOn`-th attempt (never, if nil).
    private final class FakeSession {
        var unlocked = true
        var clears = 0
        var hardLocks = 0
        let clearsOn: Int?
        init(clearsOn: Int?) { self.clearsOn = clearsOn }
    }

    private func service(_ session: FakeSession, notice: LockFailureNotice) -> CryptoService {
        let service = CryptoService()
        service.clearNativeSession = {
            session.clears += 1
            if let on = session.clearsOn, session.clears >= on { session.unlocked = false }
        }
        service.nativeSessionIsUnlocked = { session.unlocked }
        // As the app's HardLock does, minus ending the test process.
        service.hardLock = {
            session.hardLocks += 1
            notice.record()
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
        #expect(session.hardLocks == 1, "the process is ended instead")
        #expect(notice.consume(), "the next launch says why the app closed")
        #expect(!notice.consume(), "and says it once")
    }

    @Test func aClearThatTakesOnTheRetryLocks() {
        let session = FakeSession(clearsOn: 2)
        let notice = temporaryNotice()

        #expect(service(session, notice: notice).lock())
        #expect(session.clears == 2)
        #expect(session.hardLocks == 0)
        #expect(!notice.consume(), "nothing to tell")
    }

    @Test func aClearThatTakesLocksWithNoRetry() {
        let session = FakeSession(clearsOn: 1)
        let notice = temporaryNotice()

        #expect(service(session, notice: notice).lock())
        #expect(session.clears == 1)
        #expect(session.hardLocks == 0)
        #expect(!notice.consume())
    }
}

import XCTest
@testable import Llamenos

/// `DeviceAccessMonitor` (#3945): a 401 counts as the server withdrawing this device's
/// access only when `GET /api/auth/me` had accepted that same signing key before.
/// Android's `DeviceAccessMonitorTest` checks the same rule.
final class DeviceAccessMonitorTests: XCTestCase {
    private let signer = String(repeating: "a", count: 64)
    private let otherSigner = String(repeating: "b", count: 64)
    private let me = DeviceAccessMonitor.acceptingPath

    /// A monitor over an in-memory store, counting the refusals it reports.
    private final class Harness: @unchecked Sendable {
        var stored: String?
        var refusals = 0
        lazy var monitor: DeviceAccessMonitor = {
            let monitor = DeviceAccessMonitor(load: { self.stored }, save: { self.stored = $0 })
            monitor.onRefusal = { self.refusals += 1 }
            return monitor
        }()

        init(stored: String? = nil) { self.stored = stored }
    }

    func testA401ToAKeyAuthMeAcceptedIsReported() {
        let h = Harness()
        h.monitor.record(status: 200, signer: signer, path: me)
        h.monitor.record(status: 401, signer: signer, path: "/api/notes")
        XCTAssertEqual(h.refusals, 1)
    }

    func testA401ToAKeyNeverAcceptedIsNotReported() {
        // A fresh identity before an admin adds it: every request is 401, and its keys stay.
        let h = Harness()
        h.monitor.record(status: 401, signer: signer, path: me)
        h.monitor.record(status: 401, signer: signer, path: "/api/notes")
        XCTAssertEqual(h.refusals, 0)
    }

    func testAPublicRoutes2xxDoesNotCountAsAcceptance() {
        // Requests to /api/config are signed too; it answers 200 to a key nobody registered.
        let h = Harness()
        h.monitor.record(status: 200, signer: signer, path: "/api/config")
        h.monitor.record(status: 401, signer: signer, path: "/api/notes")
        XCTAssertEqual(h.refusals, 0)
        XCTAssertNil(h.stored)
    }

    func testAnEarlierIdentitysAcceptanceDoesNotCarryOver() {
        let h = Harness()
        h.monitor.record(status: 200, signer: otherSigner, path: me)
        h.monitor.record(status: 401, signer: signer, path: me)
        XCTAssertEqual(h.refusals, 0)
    }

    func testOtherRefusalsAndOutagesAreNotReported() {
        let h = Harness()
        h.monitor.record(status: 200, signer: signer, path: me)
        for status in [403, 404, 408, 429, 500, 503] {
            h.monitor.record(status: status, signer: signer, path: me)
        }
        XCTAssertEqual(h.refusals, 0)
    }

    func testTheAcceptedKeyIsStoredAndSurvivesARestart() {
        let first = Harness()
        first.monitor.record(status: 204, signer: signer, path: me)
        XCTAssertEqual(first.stored, signer)

        let relaunched = Harness(stored: first.stored)
        relaunched.monitor.record(status: 401, signer: signer, path: me)
        XCTAssertEqual(relaunched.refusals, 1)
    }

    /// #4295: the Keychain is emptied right after the reset, so a key stored then would stay.
    func testAnAnswerForARemovedIdentityStoresNothing() {
        let h = Harness()
        h.monitor.record(status: 200, signer: signer, path: me)
        h.stored = nil
        h.monitor.reset()

        h.monitor.record(status: 200, signer: signer, path: me, isCurrent: { false })
        XCTAssertNil(h.stored)

        h.monitor.record(status: 401, signer: signer, path: me)
        XCTAssertEqual(h.refusals, 0, "the removed identity's acceptance is forgotten")
    }

    func testSignerIsReadFromTheBearerToken() {
        var request = URLRequest(url: URL(string: "https://hub.example/api/auth/me")!)
        XCTAssertNil(DeviceAccessMonitor.signer(of: request))
        request.setValue(
            #"Bearer {"pubkey":"\#(signer)","timestamp":1,"token":"sig","nonce":"n"}"#,
            forHTTPHeaderField: "Authorization"
        )
        XCTAssertEqual(DeviceAccessMonitor.signer(of: request), signer)
    }
}

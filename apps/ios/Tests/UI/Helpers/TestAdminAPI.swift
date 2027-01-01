import CryptoKit
import Foundation
import XCTest

/// Real, authenticated API calls from the UI test runner, signed as the test admin —
/// the iOS counterpart of desktop's tests/api-helpers.ts. Use it to put the server in
/// the state a scenario's Given-steps describe, instead of writing tests that branch
/// on whatever state the server happens to be in.
///
/// The test admin is the identity the test backend runs with as ADMIN_PUBKEY
/// (79215a4c…af9183, ci.yml TEST_ADMIN_PUBKEY); `seedHex` is its Ed25519 seed, the
/// same fixture as ADMIN_SEED in tests/helpers.ts. Requests carry the per-request
/// Ed25519 token the server verifies in apps/worker/lib/auth.ts: a signature over
/// `LABEL_DEVICE_AUTH:pubkey:timestamp:METHOD:path:nonce`.
///
/// Header auth is the nonce-bearing domain — the server rejects the nonce-less
/// shape (which has its own label, `LABEL_DEVICE_AUTH_NO_NONCE`) on every route
/// that does not explicitly opt in. A harness that signed the other shape would
/// be testing a path the app never takes.
enum TestAdminAPI {
    static let seedHex = "f54a5851e9372b87810a8e60cdd2e7cfd80b6e31c7af18188f7db106ceda8be7" // gitleaks:allow

    /// The X25519 key the same admin is addressed by (ci.yml `TEST_ADMIN_DECRYPTION_PUBKEY`), derived
    /// from `seedHex` by tests/crypto-helpers.ts `adminHpkeRecipient()`. It is not the Ed25519
    /// signing pubkey and is never derived from it (#1283).
    static let x25519Hex = "27f9c3be4b64aa793509386bc20da41a1ce70df8f360d574f20035a17726a177"

    /// Register the admin's device, so the admin is a READER of the hubs it creates.
    ///
    /// The server seals inbound content to `readersFor(hub, 'admin')` — the registered device
    /// keys of the hub's admins — and refuses an inbound message with a 503 ("this hub has no
    /// admin able to read it") when that set is empty. `POST /api/hubs` makes the admin the
    /// hub's founder, but a founder with no registered device reads nothing, so a class hub
    /// built without this step is the hub that refusal exists to reject. The desktop registers
    /// its device on unlock and the setup wizard before it founds the hub (#1034); this is the
    /// same `POST /api/devices/register`, idempotent per `pushToken`.
    static func registerDevice(baseURL: String,
                               file: StaticString = #filePath, line: UInt = #line) {
        guard let signingHex = signingPubkeyHex(file: file, line: line) else { return }
        send("POST", "/api/devices/register", [
            "platform": "ios",
            "pushToken": "test-device-ui-admin",
            "wakeKeyPublic": x25519Hex,
            "ed25519Pubkey": signingHex,
            "x25519Pubkey": x25519Hex,
            "deviceName": "ios-ui-tests admin",
        ], baseURL: baseURL, file: file, line: line)
    }

    /// The Ed25519 pubkey the test admin signs as, which is how a roster names them.
    private static func signingPubkeyHex(file: StaticString, line: UInt) -> String? {
        guard let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: Data(hexString: seedHex)) else {
            XCTFail("The test admin seed is not a valid Ed25519 key", file: file, line: line)
            return nil
        }
        return key.publicKey.rawRepresentation.hexString
    }

    /// Put the admin on a shift three days from now. Call it before giving a hub a phone number.
    ///
    /// A hub with a number and nobody on any shift is a hotline no caller can reach, and the
    /// server says so: its five-minute check opens a "Calls reaching nobody" incident, which the
    /// app shows above every tab whichever hub is being browsed. The admin tests launch as a
    /// super-admin, who is told about every hub, so one such hub puts that banner on the screen
    /// of every admin test that runs after it. A schedule with no shift right now raises nothing.
    static func rosterAdminOffHours(hubId: String, baseURL: String,
                                    file: StaticString = #filePath, line: UInt = #line) {
        guard let signingHex = signingPubkeyHex(file: file, line: line) else { return }
        // Three days away is another day in every time zone the hub could be in.
        let today = Calendar(identifier: .gregorian).component(.weekday, from: Date()) - 1
        send("POST", "/api/hubs/\(hubId)/shifts", [
            "id": UUID().uuidString.lowercased(),
            "encryptedName": "Off-hours cover",
            "startTime": "09:00",
            "endTime": "17:00",
            "days": [(today + 3) % 7],
            "userPubkeys": [signingHex],
        ], baseURL: baseURL, file: file, line: line)
    }

    /// Enable (or disable) case management for a hub.
    static func setCaseManagement(enabled: Bool, hubId: String, baseURL: String,
                                  file: StaticString = #filePath, line: UInt = #line) {
        send("PUT", "/api/hubs/\(hubId)/settings/cms/case-management", ["enabled": enabled],
             baseURL: baseURL, file: file, line: line)
    }

    /// Apply a bundled CMS template (packages/protocol/templates/<id>.json) to a hub.
    static func applyTemplate(_ templateId: String, hubId: String, baseURL: String,
                              file: StaticString = #filePath, line: UInt = #line) {
        send("POST", "/api/hubs/\(hubId)/settings/cms/templates/apply", ["templateId": templateId, "hubId": hubId],
             baseURL: baseURL, file: file, line: line)
    }

    /// The test server's simulation secret, matching DEV_RESET_SECRET / E2E_TEST_SECRET in
    /// docker-compose.test.yml.
    static var testSecret: String {
        ProcessInfo.processInfo.environment["E2E_TEST_SECRET"]
            ?? ProcessInfo.processInfo.environment["TEST_RESET_SECRET"]
            ?? "test-reset-secret"
    }

    /// The test admin's device on hubs' authority chains (`TestAdminHubChain`, shared with
    /// the app's UI_TESTING build): founding hubs and signing members in.
    static func chain(baseURL: String) throws -> TestAdminHubChain {
        try TestAdminHubChain(seedHex: seedHex, baseURL: baseURL, timeout: BaseUITest.eventBackstop, testSecret: testSecret)
    }

    /// Found a hub through the route an operator uses, as the test admin's device founds one
    /// (a signed genesis, the hub's bundle policies and its reader groups, #2963/#3133/#4000),
    /// and return its id. Use this when a scenario needs a hub in a known state that the
    /// class-wide hub — shared by every test in the class — cannot promise, e.g. one that has
    /// no records. `withReaderGroups: false` founds the hub a founding interrupted before its
    /// groups leaves, which the admin app's `maintain-groups` job finishes.
    static func createHub(name: String, baseURL: String, withReaderGroups: Bool = true,
                          file: StaticString = #filePath, line: UInt = #line) -> String? {
        do {
            return try chain(baseURL: baseURL).foundHub(name: name, withReaderGroups: withReaderGroups)
        } catch {
            XCTFail("Founding hub \(name) failed: \(error)", file: file, line: line)
            return nil
        }
    }

    /// Make the existing user `pubkey` hold exactly `roleIds` in `hubId`: the signed
    /// `role_grant`s a hub admin's client makes (#3133) — there is no unsigned member write.
    static func setMemberBundles(pubkey: String, hubId: String, roleIds: [String], baseURL: String,
                                 file: StaticString = #filePath, line: UInt = #line) {
        do {
            try chain(baseURL: baseURL).setMemberBundles(pubkey: pubkey, hubId: hubId, roleIds: roleIds)
        } catch {
            XCTFail("Signing \(pubkey.prefix(12))… into \(hubId) as \(roleIds) failed: \(error)", file: file, line: line)
        }
    }

    /// Send a signed JSON request and fail the calling test on anything but 2xx.
    @discardableResult
    static func send(_ method: String, _ path: String, _ body: [String: Any]? = nil, baseURL: String,
                     file: StaticString = #filePath, line: UInt = #line) -> Data? {
        guard let url = URL(string: baseURL + path) else {
            XCTFail("Invalid URL \(baseURL)\(path)", file: file, line: line)
            return nil
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        // The event is the server's answer; the budget is only the bound on a server that never
        // gives one. A fixed 15s was a guess at how long a request takes, and a hosted runner's
        // server answered `POST /hubs/:id/onboard` in 11s, and a `POST /api/hubs` was still unanswered after 15s.
        request.timeoutInterval = BaseUITest.eventBackstop
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        do {
            request.setValue("Bearer \(try authorization(method: method, path: url.path))",
                             forHTTPHeaderField: "Authorization")
            if let body { request.httpBody = try JSONSerialization.data(withJSONObject: body) }
        } catch {
            XCTFail("Could not sign \(method) \(path): \(error)", file: file, line: line)
            return nil
        }

        var status = -1
        var responseData: Data?
        var transportError: String?
        let done = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: request) { data, response, error in
            defer { done.signal() }
            transportError = error?.localizedDescription
            status = (response as? HTTPURLResponse)?.statusCode ?? -1
            responseData = data
        }.resume()
        guard done.wait(timeout: .now() + BaseUITest.eventBackstop + 5) == .success else {
            XCTFail("\(method) \(path) timed out", file: file, line: line)
            return nil
        }
        guard (200...299).contains(status) else {
            let text = responseData.map { String(decoding: $0, as: UTF8.self) } ?? ""
            XCTFail("\(method) \(path) → \(transportError ?? "HTTP \(status)") \(text)", file: file, line: line)
            return nil
        }
        return responseData
    }

    /// `{"pubkey","timestamp","token","nonce"}` for the Authorization header — one
    /// implementation of the token format, `TestAdminHubChain.authorization`.
    static func authorization(method: String, path: String) throws -> String {
        try chain(baseURL: "").authorization(method: method, path: path)
    }
}

private extension Data {
    init(hexString: String) {
        var bytes = [UInt8]()
        bytes.reserveCapacity(hexString.count / 2)
        var index = hexString.startIndex
        while index < hexString.endIndex {
            let next = hexString.index(index, offsetBy: 2)
            bytes.append(UInt8(hexString[index..<next], radix: 16) ?? 0)
            index = next
        }
        self.init(bytes)
    }

    var hexString: String { map { String(format: "%02x", $0) }.joined() }
}

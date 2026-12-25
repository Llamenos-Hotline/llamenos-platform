import CryptoKit
import XCTest
@testable import Llamenos

/// `packages/crypto/tests/fixtures/v2/hub-chain.json` and `recovery.json` (#2963;
/// wire spec §6.2) through this app's production reader:
/// ``CryptoService/hubChainCall(requestJson:)`` over UniFFI, the call
/// ``HubChainService`` verifies every served chain with. Each positive yields the
/// crate's head and state hash; each negative — the forked pair, the revoked-admin
/// race, a server-substituted epoch pk, `migration: 1`, … — fails with its closed
/// rejection code, never merely an error.
final class HubChainVectorTests: XCTestCase {

    private func load(_ name: String) throws -> [String: Any] {
        var dir = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { dir.deleteLastPathComponent() }   // Unit, Tests, ios, apps, <repo>
        let url = dir.appendingPathComponent("packages/crypto/tests/fixtures/v2/\(name)")
        return try XCTUnwrap(try JSONSerialization.jsonObject(with: try Data(contentsOf: url)) as? [String: Any])
    }

    private func json(_ object: Any) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: object), as: UTF8.self)
    }

    /// The case's `HubChainInput` as a `verify` request.
    private func verifyRequest(_ f: [String: Any], _ c: [String: Any]) throws -> String {
        let chain = try XCTUnwrap(f["chain"] as? [Any])
        let prefix = try XCTUnwrap(c["prefix"] as? Int)
        let append = try XCTUnwrap(c["append"] as? [Any])
        var request: [String: Any] = [
            "op": "verify",
            "links": Array(chain.prefix(prefix)) + append,
            "userChains": f["userChains"] as Any,
        ]
        if let anchor = c["anchor"] { request["anchor"] = anchor }
        return try json(request)
    }

    func testHubChainPositivesYieldTheCratesHeadAndState() throws {
        let f = try load("hub-chain.json")
        let positives = try XCTUnwrap(f["positives"] as? [[String: Any]])
        XCTAssertEqual(positives.count, 31)
        for p in positives {
            let answer = try CryptoService().hubChainCall(requestJson: try verifyRequest(f, p))
            let verified = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(answer.utf8)) as? [String: Any])
            let expect = try XCTUnwrap(p["expect"] as? [String: Any])
            XCTAssertEqual(verified["stateHash"] as? String, expect["stateHash"] as? String, p["name"] as? String ?? "")
            XCTAssertEqual(
                (verified["head"] as? [String: Any])?["hash"] as? String,
                (expect["head"] as? [String: Any])?["hash"] as? String,
                p["name"] as? String ?? ""
            )
        }
    }

    func testHubChainNegativesFailWithTheirCode() throws {
        let f = try load("hub-chain.json")
        let negatives = try XCTUnwrap(f["negatives"] as? [[String: Any]])
        XCTAssertEqual(negatives.count, 48)
        for n in negatives {
            let request = try verifyRequest(f, n)
            XCTAssertEqual(
                codeOfFailure { _ = try CryptoService().hubChainCall(requestJson: request) },
                n["expect"] as? String,
                n["name"] as? String ?? ""
            )
        }
    }

    func testRecoveryVectorsOpenAndFailByCode() throws {
        let f = try load("recovery.json")
        func request(_ c: [String: Any]) throws -> String {
            try json([
                "op": "verifySigchain",
                "links": c["chain"] as Any,
                "userChains": f["userChains"] as Any,
                "hubChains": f["hubChains"] as Any,
                "hubAnchors": c["hubAnchors"] as Any,
            ])
        }
        for p in try XCTUnwrap(f["positives"] as? [[String: Any]]) {
            let answer = try CryptoService().hubChainCall(requestJson: try request(p))
            let state = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(answer.utf8)) as? [String: Any])
            XCTAssertEqual(
                state["activeDevicePubkeys"] as? [String],
                (p["expect"] as? [String: Any])?["activeDevicePubkeys"] as? [String]
            )
        }
        let negatives = try XCTUnwrap(f["negatives"] as? [[String: Any]])
        XCTAssertEqual(negatives.count, 8)
        for n in negatives {
            let r = try request(n)
            XCTAssertEqual(codeOfFailure { _ = try CryptoService().hubChainCall(requestJson: r) }, n["expect"] as? String, n["name"] as? String ?? "")
        }
    }

    /// `hub-invite.json` (#3142): every signed invite record opens, or fails with its
    /// closed code, through `verifyInvite` — the call ``HubChainService/verifyInviteRecords(hubId:invites:)``
    /// makes — and the record this app signs through `mobileHubInviteSign...` is the
    /// crate's own, byte for byte (Ed25519 is deterministic).
    func testHubInviteVectorsOpenAndFailByCode() throws {
        let f = try load("hub-invite.json")
        func request(_ c: [String: Any]) throws -> String {
            var r: [String: Any] = [
                "op": "verifyInvite",
                "invite": c["invite"] as Any,
                "links": f["chain"] as Any,
                "userChains": f["userChains"] as Any,
            ]
            if let code = c["code"] as? String { r["code"] = code }
            return try json(r)
        }
        let positives = try XCTUnwrap(f["positives"] as? [[String: Any]])
        XCTAssertEqual(positives.count, 2)
        for p in positives {
            let answer = try CryptoService().hubChainCall(requestJson: try request(p))
            let verified = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(answer.utf8)) as? [String: Any])
            let expect = try XCTUnwrap(p["expect"] as? [String: Any])
            XCTAssertEqual(verified["inviter"] as? String, expect["inviter"] as? String, p["name"] as? String ?? "")
            XCTAssertEqual(verified["bundles"] as? [String], expect["bundles"] as? [String], p["name"] as? String ?? "")
            XCTAssertEqual(verified["inviteCodeHash"] as? String, expect["inviteCodeHash"] as? String, p["name"] as? String ?? "")
        }
        let negatives = try XCTUnwrap(f["negatives"] as? [[String: Any]])
        XCTAssertEqual(negatives.count, 7)
        for n in negatives {
            let r = try request(n)
            XCTAssertEqual(codeOfFailure { _ = try CryptoService().hubChainCall(requestJson: r) }, n["expect"] as? String, n["name"] as? String ?? "")
        }
    }

    /// The format-2 keyring fixtures (#2961, #3247; wire spec §6.1) through this app's
    /// production keyring calls over UniFFI — `mobileV2` (what ``CryptoService/v2Call(_:)``
    /// calls), and `mobileV2SealTier` / `mobileV2OpenTier` for a tier's content — as the fixture's device: every step's exact answer, every refusal's
    /// closed code. Desktop's `v2_vectors_through_the_v2_call_command` is the same replay.
    func testKeyringVectorsReplayThroughMobileV2() throws {
        for name in ["sealed-document", "group-grant", "index-key", "thread-key"] {
            let f = try load("\(name).json")
            let service = CryptoService()
            try unlockAsKeyringFixtureDevice(service, fixture: name)
            defer { service.lock() }
            let user = try XCTUnwrap(f["user"] as? String)
            let steps = try XCTUnwrap(f["steps"] as? [[String: Any]])
            XCTAssertGreaterThan(steps.count, 2, "\(name) carries its steps")
            for s in steps {
                let step = "\(name): \(s["name"] as? String ?? "")"
                var request = try XCTUnwrap(s["request"] as? [String: Any])
                for (k, v) in request {
                    if let text = v as? String, text.hasPrefix("$") { request[k] = f[String(text.dropFirst())] }
                }
                let op = try XCTUnwrap(s["op"] as? String)
                // A tier's content crosses as bytes (#3247): the step's `plaintextHex` is the
                // byte argument, and an opened tier's bytes the `{plaintextHex}` answer.
                let call: () throws -> String
                switch op {
                case "sealTier":
                    let plaintext = try XCTUnwrap(Data(hexString: try XCTUnwrap(request.removeValue(forKey: "plaintextHex") as? String)))
                    let body = try json(request)
                    call = { try mobileV2SealTier(requestJson: body, plaintext: plaintext) }
                case "openTier":
                    let body = try json(request)
                    call = {
                        let opened = try mobileV2OpenTier(requestJson: body)
                        return try self.json(["plaintextHex": opened.map { String(format: "%02x", $0) }.joined()])
                    }
                default:
                    request["op"] = op
                    let body = try json(request)
                    call = { try mobileV2(user: user, requestJson: body) }
                }
                if let want = s["expect"] {
                    let got = try JSONSerialization.jsonObject(with: Data(try call().utf8))
                    XCTAssertTrue(
                        (Self.withoutAlertDetail(got) as AnyObject).isEqual(Self.withoutAlertDetail(want)),
                        "\(step): answer differs"
                    )
                } else {
                    XCTAssertEqual(
                        codeOfFailure { _ = try call() },
                        s["expectCode"] as? String,
                        step
                    )
                }
            }
        }
    }

    /// thread-key.json's `plaintext` (#4035), computed here apart from the crate: a signed
    /// generation's tier plaintext is `sk ‖ SHA-256(signing message ‖ signer ‖
    /// u16be(len(signerUser)) ‖ signerUser)`, and the three refusals it names are
    /// `adoptThread` steps ``testKeyringVectorsReplayThroughMobileV2()`` replays to
    /// `decryption_failed`.
    func testThreadKeyPlaintextVectorMatchesItsFormula() throws {
        let f = try load("thread-key.json")
        let p = try XCTUnwrap(f["plaintext"] as? [String: Any])
        func hex(_ k: String) throws -> Data {
            try XCTUnwrap(Data(hexString: try XCTUnwrap(p[k] as? String)), k)
        }
        let user = Data(try XCTUnwrap(p["signerUser"] as? String).utf8)
        var input = try hex("signingMessageHex")
        input.append(try hex("signer"))
        input.append(contentsOf: [UInt8(user.count >> 8), UInt8(user.count & 0xff)])
        input.append(user)
        let commitment = Data(SHA256.hash(data: input))
        XCTAssertEqual(commitment, try hex("commitmentHex"))
        let plaintext = try hex("plaintextHex")
        XCTAssertEqual(plaintext.count, 64)
        XCTAssertEqual(plaintext.suffix(32), commitment)
        let refusals = try XCTUnwrap(p["refusals"] as? [String])
        XCTAssertEqual(refusals.count, 3)
        let steps = try XCTUnwrap(f["steps"] as? [[String: Any]])
        for name in refusals {
            let step = try XCTUnwrap(steps.first { ($0["name"] as? String) == name }, name)
            XCTAssertEqual(step["op"] as? String, "adoptThread", name)
            XCTAssertEqual(step["expectCode"] as? String, "decryption_failed", name)
        }
    }

    /// An alert's `detail` is prose, never compared (as on desktop).
    private static func withoutAlertDetail(_ v: Any) -> Any {
        guard var o = v as? [String: Any], let alerts = o["alerts"] as? [[String: Any]] else { return v }
        o["alerts"] = alerts.map { a in var a = a; a["detail"] = ""; return a }
        return o
    }
}

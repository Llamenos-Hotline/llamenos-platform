#if UI_TESTING
import CryptoKit
import Foundation

/// The well-known test admin's DEVICE acting on hubs' authority chains (#2963, #3133) —
/// compiled only into UI_TESTING builds of the app and into the UI test runner.
///
/// A hub is founded by its founder's signed genesis, and every membership is a signed
/// `role_grant` on the hub's chain: there is no unsigned member write, and the server
/// validates every link through the crate before storing it. The UI suite needs hubs and
/// members, so it plays the test admin's device the way a real admin's client does it:
///
/// - **founder** — `foundHub` signs the new hub's genesis on `POST /api/hubs`, then a
///   `policy {kind: bundle}` link for every bundle the hub can grant;
/// - **promotion** — `setMemberBundles` signs a `role_grant` (or `role_revoke`) for a
///   user the server already knows, as a hub admin's client does for a member.
///
/// The crate builds each link from an intent and hands back its signing message
/// (`mobileHubChain` `build` / `signingMessage` / `assemble` — the ops for a signer whose
/// key lives outside a crate session); the admin seed signs it here. The same code runs
/// in the runner (class hubs, seeded members) and in the app (the launch's own device,
/// which the runner cannot know before the app makes its key).
///
/// The crate refuses a genesis whose signer has no user chain and cannot make one from a
/// raw seed: `bun tests/tools/ensure-test-admin-identity.ts <url>` gives the admin its
/// chain (apps/ios/scripts/native-backend.sh runs it when it starts the test backend).
///
/// Every call blocks on the network: call it from the runner's own thread or a detached
/// task, never from the main actor.
struct TestAdminHubChain {
    struct Failure: Error, CustomStringConvertible {
        let description: String
    }

    let baseURL: String
    /// Bound on one request a server never answers — the event is the answer.
    let timeout: TimeInterval
    private let key: Curve25519.Signing.PrivateKey

    /// The test admin's user pubkey; its one device key is the same key.
    var adminPubkeyHex: String { Self.hex(key.publicKey.rawRepresentation) }

    init(seedHex: String, baseURL: String, timeout: TimeInterval) throws {
        guard let seed = Self.bytes(hex: seedHex), seed.count == 32 else {
            throw Failure(description: "The test admin seed is not 32 bytes of hex")
        }
        self.key = try Curve25519.Signing.PrivateKey(rawRepresentation: seed)
        self.baseURL = baseURL.hasSuffix("/") ? String(baseURL.dropLast()) : baseURL
        self.timeout = timeout
    }

    // MARK: - Founder and promotion

    /// Found a hub as the test admin's device does and answer its id: a client-minted id
    /// and the founder's signed new-hub genesis on `POST /api/hubs`, then a bundle policy
    /// for every bundle the hub can grant — the founder's first, since the first policy
    /// ends the genesis bootstrap — so the grants and invites a scenario makes name
    /// defined bundles.
    func foundHub(name: String) throws -> String {
        let founding = try object(request("GET", "/api/hubs/founding"))
        let founderBundles = ((founding["bundles"] as? [[String: Any]]) ?? [])
            .compactMap { $0["bundle"] as? String }
            .sorted()
        let id = UUID().uuidString.lowercased()
        let userHead = try adminUserHead()
        let (genesis, head) = try sign(hub: id, prev: nil, userHead: userHead,
                                       intent: ["type": "genesis", "bundles": founderBundles])
        let created = try object(request("POST", "/api/hubs", ["id": id, "name": name, "genesis": genesis]))
        guard let hub = created["hub"] as? [String: Any], hub["id"] as? String == id else {
            throw Failure(description: "POST /api/hubs did not answer { hub: { id: \(id) } }: \(created)")
        }
        let grantable = try bundles(of: id)
        let ordered = founderBundles + grantable.keys.filter { !founderBundles.contains($0) }.sorted()
        var prev = head
        for bundle in ordered {
            prev = try append(hubId: id, prev: prev, userHead: userHead,
                              intent: try policyIntent(bundle, grantable))
        }
        return id
    }

    /// Make `pubkey` hold exactly `roleIds` in `hubId`, as a hub admin's client does: a
    /// signed `role_grant` for each bundle they lack and a `role_revoke` for each they hold
    /// beyond it, defining first any bundle the chain lacks. `[]` removes them from the hub.
    /// A lost race for the head (409 `chain_head_moved`) re-reads, re-decides and re-signs.
    func setMemberBundles(pubkey: String, hubId: String, roleIds: [String]) throws {
        let userHead = try adminUserHead()
        let wanted = Set(roleIds)
        for _ in 1...3 {
            let view = try readChain(hubId: hubId)
            let held = view.held[pubkey] ?? []
            var intents: [[String: Any]] = []
            let undefined = wanted.subtracting(view.defined).sorted()
            if !undefined.isEmpty {
                let grantable = try bundles(of: hubId)
                intents += try undefined.map { try policyIntent($0, grantable) }
            }
            intents += wanted.subtracting(held).sorted().map { ["type": "roleGrant", "user": pubkey, "bundle": $0] }
            intents += held.subtracting(wanted).sorted().map { ["type": "roleRevoke", "user": pubkey, "bundle": $0] }
            do {
                var prev = view.head
                for intent in intents {
                    prev = try append(hubId: hubId, prev: prev, userHead: userHead, intent: intent)
                }
                return
            } catch is HeadMoved {
                continue
            }
        }
        throw Failure(description: "setting \(pubkey.prefix(12))…'s bundles in \(hubId): the chain head kept moving")
    }

    // MARK: - Requests

    /// `{"pubkey","timestamp","token","nonce"}` for the Authorization header: the
    /// per-request Ed25519 token apps/worker/lib/auth.ts verifies, over the URL's path
    /// (never its query).
    func authorization(method: String, path: String) throws -> String {
        let pubkey = adminPubkeyHex
        let timestamp = Int(Date().timeIntervalSince1970 * 1000)
        let nonce = Self.hex(Data((0..<16).map { _ in UInt8.random(in: 0...255) }))
        let message = "\(CryptoLabels.LABEL_DEVICE_AUTH):\(pubkey):\(timestamp):\(method):\(path):\(nonce)"
        let token = Self.hex(try key.signature(for: Data(message.utf8)))
        let json = try JSONSerialization.data(withJSONObject: ["pubkey": pubkey, "timestamp": timestamp, "token": token, "nonce": nonce])
        return String(decoding: json, as: UTF8.self)
    }

    /// A signed JSON request: the status and body, or a transport failure.
    func send(_ method: String, _ path: String, _ body: [String: Any]? = nil) throws -> (status: Int, body: Data) {
        guard let url = URL(string: baseURL + path) else { throw Failure(description: "Invalid URL \(baseURL)\(path)") }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = timeout
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(try authorization(method: method, path: url.path))", forHTTPHeaderField: "Authorization")
        if let body { request.httpBody = try JSONSerialization.data(withJSONObject: body) }
        var status = -1
        var data = Data()
        var transportError: String?
        let done = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: request) { d, response, error in
            defer { done.signal() }
            transportError = error?.localizedDescription
            status = (response as? HTTPURLResponse)?.statusCode ?? -1
            data = d ?? Data()
        }.resume()
        guard done.wait(timeout: .now() + timeout + 5) == .success else {
            throw Failure(description: "\(method) \(path) timed out")
        }
        if let transportError { throw Failure(description: "\(method) \(path) → \(transportError)") }
        return (status, data)
    }

    /// A signed JSON request that throws on anything but 2xx.
    func request(_ method: String, _ path: String, _ body: [String: Any]? = nil) throws -> Data {
        let (status, data) = try send(method, path, body)
        guard (200...299).contains(status) else {
            throw Failure(description: "\(method) \(path) → HTTP \(status) \(String(decoding: data, as: UTF8.self).prefix(400))")
        }
        return data
    }

    // MARK: - Links

    /// The append lost the compare-and-set: re-read the chain and decide again.
    private struct HeadMoved: Error {}

    private func crate(_ op: String, _ request: [String: Any]) throws -> [String: Any] {
        var full = request
        full["op"] = op
        let json = String(decoding: try JSONSerialization.data(withJSONObject: full), as: UTF8.self)
        return try object(Data(try mobileHubChain(requestJson: json).utf8))
    }

    /// The test admin's user-chain head — the head every link it signs names.
    private func adminUserHead() throws -> [String: Any] {
        let answer = try object(request("GET", "/api/users/\(adminPubkeyHex)/sigchain"))
        guard let last = (answer["links"] as? [[String: Any]])?.last, let seq = last["seqNo"], let hash = last["hash"] else {
            throw Failure(description: "The test admin has no user sigchain on \(baseURL), so it cannot sign a hub link (#3133). "
                + "Run: bun tests/tools/ensure-test-admin-identity.ts \(baseURL)")
        }
        return ["seq": seq, "hash": hash]
    }

    /// One link from `intent` on `prev` (nil for a genesis), signed as the test admin: the
    /// crate builds the unsigned link and its signing message, the seed signs it, the crate
    /// assembles it. Answers the link and the head it makes.
    private func sign(hub: String, prev: [String: Any]?, userHead: [String: Any],
                      intent: [String: Any]) throws -> (link: [String: Any], head: [String: Any]) {
        let unsigned = try crate("build", [
            "hub": hub, "prev": prev ?? NSNull(), "signerUser": adminPubkeyHex, "signerUserHead": userHead, "intent": intent,
        ])
        let signing = try crate("signingMessage", ["unsigned": unsigned, "signerDevice": adminPubkeyHex])
        guard let messageHex = signing["message"] as? String, let message = Self.bytes(hex: messageHex),
              let entryHash = signing["entryHash"] else {
            throw Failure(description: "the crate answered no signing message: \(signing)")
        }
        let sig = Self.hex(try key.signature(for: message))
        let link = try crate("assemble", ["unsigned": unsigned, "signerDevice": adminPubkeyHex, "sig": sig])
        return (link, ["seq": unsigned["seq"] ?? 0, "hash": entryHash])
    }

    /// Sign `intent` on `prev` and append it; the server's answer is the next head.
    private func append(hubId: String, prev: [String: Any], userHead: [String: Any], intent: [String: Any]) throws -> [String: Any] {
        let (link, _) = try sign(hub: hubId, prev: prev, userHead: userHead, intent: intent)
        let (status, data) = try send("POST", "/api/hubs/\(hubId)/chain", ["link": link])
        let answer = try? object(data)
        if status == 409, answer?["code"] as? String == "chain_head_moved" { throw HeadMoved() }
        guard (200...299).contains(status), let head = answer?["head"] as? [String: Any] else {
            throw Failure(description: "POST /api/hubs/\(hubId)/chain (\(intent["type"] ?? "?")) → HTTP \(status) \(String(decoding: data, as: UTF8.self).prefix(400))")
        }
        return head
    }

    /// The bundles `hubId` can grant, with their concrete permissions (`GET /hubs/:id/bundles`).
    private func bundles(of hubId: String) throws -> [String: [String]] {
        let answer = try object(request("GET", "/api/hubs/\(hubId)/bundles"))
        var out: [String: [String]] = [:]
        for b in (answer["bundles"] as? [[String: Any]]) ?? [] {
            if let id = b["bundle"] as? String { out[id] = (b["permissions"] as? [String]) ?? [] }
        }
        return out
    }

    private func policyIntent(_ bundle: String, _ grantable: [String: [String]]) throws -> [String: Any] {
        guard let permissions = grantable[bundle] else { throw Failure(description: "bundle \(bundle) is not grantable") }
        return ["type": "bundlePolicy", "bundle": bundle, "permissions": permissions.sorted()]
    }

    /// The runner's fold of a hub chain: its head, the bundles it defines, each user's
    /// bundles — for deciding what to sign. The crate is the verifier, and the server
    /// re-validates every link appended.
    private struct ChainView {
        let head: [String: Any]
        let defined: Set<String>
        let held: [String: Set<String>]
    }

    private func readChain(hubId: String) throws -> ChainView {
        var links: [[String: Any]] = []
        while true {
            let page = try object(request("GET", "/api/hubs/\(hubId)/chain?from=\(links.count + 1)"))
            let got = (page["links"] as? [[String: Any]]) ?? []
            links += got
            if (page["hasMore"] as? Bool) != true || got.isEmpty { break }
        }
        guard let last = links.last else { throw Failure(description: "hub \(hubId) has no authority chain") }
        var defined = Set<String>()
        var held: [String: Set<String>] = [:]
        for link in links {
            guard let body = link["body"] as? [String: Any] else { continue }
            let user = body["user"] as? String
            let bundle = body["bundle"] as? String
            switch body["type"] as? String {
            case "genesis":
                for m in (body["members"] as? [[String: Any]]) ?? [] {
                    if let u = m["user"] as? String { held[u] = Set((m["bundles"] as? [String]) ?? []) }
                }
            case "policy":
                if body["kind"] as? String == "bundle", let bundle { defined.insert(bundle) }
            case "role_grant":
                if let user, let bundle { held[user, default: []].insert(bundle) }
            case "role_revoke":
                if let user, let bundle { held[user]?.remove(bundle) }
            default:
                break
            }
        }
        return ChainView(head: ["seq": last["seq"] ?? 0, "hash": last["entryHash"] ?? ""], defined: defined, held: held)
    }

    private func object(_ data: Data) throws -> [String: Any] {
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw Failure(description: "not a JSON object: \(String(decoding: data, as: UTF8.self).prefix(300))")
        }
        return obj
    }

    // MARK: - Hex

    private static func hex<D: DataProtocol>(_ bytes: D) -> String {
        bytes.map { String(format: "%02x", $0) }.joined()
    }

    private static func bytes(hex: String) -> Data? {
        guard hex.count % 2 == 0, hex.allSatisfy(\.isHexDigit) else { return nil }
        var out = Data(capacity: hex.count / 2)
        var index = hex.startIndex
        while index < hex.endIndex {
            let next = hex.index(index, offsetBy: 2)
            guard let byte = UInt8(hex[index..<next], radix: 16) else { return nil }
            out.append(byte)
            index = next
        }
        return out
    }
}
#endif

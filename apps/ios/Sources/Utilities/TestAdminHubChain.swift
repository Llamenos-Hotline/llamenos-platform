#if UI_TESTING
import CryptoKit
import Foundation

/// The well-known test admin's DEVICE acting on hubs' authority chains (#2963, #3133) —
/// compiled only into UI_TESTING builds of the app and into the UI test runner.
///
/// A hub is founded by its founder's signed genesis, and every membership is a signed
/// role grant on the hub's chain: there is no unsigned member write, and the server
/// validates every link through the crate before storing it. The UI suite needs hubs and
/// members, so it plays the test admin's device the way a real admin's client does it:
///
/// - **founder** — `foundHub` signs the new hub's genesis on `POST /api/hubs`, then a
///   bundle policy for every bundle the hub can grant, then has the hub's reader groups
///   made, as the founder's app does (#4000);
/// - **promotion** — `setMemberBundles` signs a role grant (or revoke) for a user the
///   server already knows, as a hub admin's client does for a member.
///
/// The reader groups are the one step not done here: a `group_epoch` carries a fresh key
/// whose secret its signer's keyring keeps, and the harness opens, seals and grants every
/// group through ONE keyring, the test admin's on the test server
/// (`/api/test-simulate/hub-founding-groups`, `thread-readers`, `hub-value`). A group made
/// anywhere else would be one that keyring could never grant to a launched app.
///
/// Nothing here builds, signs, hashes or reads a link. The crate builds and signs each
/// link from an intent (`mobileHubChainSignWithSigningKey` — `mobileHubChainSign` for a
/// key held outside the crate session, because inside the app that session holds the
/// launch's own device key, not the admin's), verifies every chain the harness decides
/// against (`verify`, `verifySigchain`), and makes every auth token. The same code runs
/// in the runner (class hubs, seeded members) and in the app (the launch's own device,
/// which the runner cannot know before the app makes its key).
///
/// The crate refuses a genesis whose signer has no user chain:
/// `bun tests/tools/ensure-test-admin-identity.ts <url>` gives the admin its chain
/// (apps/ios/scripts/native-backend.sh runs it when it starts the test backend).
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

    /// The test admin's user pubkey; its one device key is the same key.
    let adminPubkeyHex: String

    /// The test server's simulation secret (`X-Test-Secret`), which founding a hub with its
    /// reader groups needs. `nil` where nothing here founds a hub (the app's promotion path).
    let testSecret: String?

    init(seedHex: String, baseURL: String, timeout: TimeInterval, testSecret: String? = nil) throws {
        guard let seed = Self.bytes(hex: seedHex), seed.count == 32 else {
            throw Failure(description: "The test admin seed is not 32 bytes of hex")
        }
        self.seedHex = seedHex
        self.adminPubkeyHex = Self.hex(try Curve25519.Signing.PrivateKey(rawRepresentation: seed).publicKey.rawRepresentation)
        self.baseURL = baseURL.hasSuffix("/") ? String(baseURL.dropLast()) : baseURL
        self.timeout = timeout
        self.testSecret = testSecret
    }

    // MARK: - Founder and promotion

    /// Found a hub as the test admin's device does and answer its id: a client-minted id
    /// and the founder's signed new-hub genesis on `POST /api/hubs`, then a bundle policy
    /// for every bundle the hub can grant — the founder's first, since the first policy
    /// ends the genesis bootstrap — so the grants and invites a scenario makes name
    /// defined bundles, then every purpose group the app's founding creates
    /// (`completeFounding`: the reader purposes of the chain's catalogue version and each
    /// channel's responders), made by the test admin's keyring and granted to every member.
    ///
    /// `withReaderGroups: false` founds the hub a founding interrupted before its groups
    /// leaves behind — the state the admin app's `maintain-groups` job recovers.
    func foundHub(name: String, withReaderGroups: Bool = true) throws -> String {
        let founding = try object(request(method: "GET", path: "/api/hubs/founding"))
        let founderBundles = ((founding["bundles"] as? [[String: Any]]) ?? [])
            .compactMap { $0["bundle"] as? String }
            .sorted()
        let id = UUID().uuidString.lowercased()
        let userHead = try adminUserHead()
        let genesis = try sign(hub: id, prev: nil, userHead: userHead,
                               intent: ["type": "genesis", "bundles": founderBundles])
        let created = try object(request(method: "POST", path: "/api/hubs", body: ["id": id, "name": name, "genesis": genesis.link]))
        guard let hub = created["hub"] as? [String: Any], hub["id"] as? String == id else {
            throw Failure(description: "POST /api/hubs did not answer { hub: { id: \(id) } }: \(created)")
        }
        let grantable = try bundles(of: id)
        let ordered = founderBundles + grantable.keys.filter { !founderBundles.contains($0) }.sorted()
        var prev = genesis.head
        for bundle in ordered {
            prev = try append(hubId: id, prev: prev, userHead: userHead,
                              intent: try policyIntent(bundle, grantable))
        }
        if withReaderGroups { try createFoundingGroups(hubId: id) }
        return id
    }

    /// Have the test admin's keyring on the test server make `hubId`'s founding groups
    /// (`POST /api/test-simulate/hub-founding-groups`). Idempotent.
    func createFoundingGroups(hubId: String) throws {
        try simulate(method: "POST", path: "/api/test-simulate/hub-founding-groups", body: ["hubId": hubId, "founderSeed": seedHex])
    }

    /// A request to the test server's simulation surface, which takes its secret
    /// (`X-Test-Secret`) instead of a signed token; throws on anything but 2xx.
    private func simulate(method: String, path: String, body: [String: Any]) throws {
        guard let testSecret else {
            throw Failure(description: "\(method) \(path) needs the test server's secret")
        }
        guard let url = URL(string: baseURL + path) else { throw Failure(description: "Invalid URL \(baseURL)\(path)") }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = timeout
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(testSecret, forHTTPHeaderField: "X-Test-Secret")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (status, data) = try perform(request, label: "\(method) \(path)")
        guard (200...299).contains(status) else {
            throw Failure(description: "\(method) \(path) → HTTP \(status) \(String(decoding: data, as: UTF8.self).prefix(400))")
        }
    }

    /// Make `pubkey` hold exactly `roleIds` in `hubId`, as a hub admin's client does: a
    /// signed role grant for each bundle they lack and a role revoke for each they hold
    /// beyond it, defining first any bundle the chain lacks. `[]` removes them from the hub.
    /// The decision is made against the crate's verified state of the chain, never a fold
    /// of the served links. A lost race for the head (409 `chain_head_moved`) re-reads,
    /// re-verifies, re-decides and re-signs.
    func setMemberBundles(pubkey: String, hubId: String, roleIds: [String]) throws {
        let userHead = try adminUserHead()
        let wanted = Set(roleIds)
        for _ in 1...3 {
            let verified = try verifiedChain(hubId: hubId)
            let defined = Set(verified.state.bundles.map(\.bundle))
            let held = Set(verified.state.members.first { $0.user == pubkey }?.bundles ?? [])
            var intents: [[String: Any]] = []
            let undefined = wanted.subtracting(defined).sorted()
            if !undefined.isEmpty {
                let grantable = try bundles(of: hubId)
                intents += try undefined.map { try policyIntent($0, grantable) }
            }
            intents += wanted.subtracting(held).sorted().map { ["type": "roleGrant", "user": pubkey, "bundle": $0] }
            intents += held.subtracting(wanted).sorted().map { ["type": "roleRevoke", "user": pubkey, "bundle": $0] }
            do {
                var prev = verified.head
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
    /// (never its query). The crate builds and signs the message
    /// (`mobileCreateAuthTokenFromSigningKey`) — the token format has one implementation.
    func authorization(method: String, path: String) throws -> String {
        let token = try mobileCreateAuthTokenFromSigningKey(
            signingKeyHex: seedHex, timestamp: UInt64(Date().timeIntervalSince1970 * 1000), method: method, path: path
        )
        var header: [String: Any] = ["pubkey": token.pubkey, "timestamp": token.timestamp, "token": token.token]
        if let nonce = token.nonce { header["nonce"] = nonce }
        return String(decoding: try JSONSerialization.data(withJSONObject: header), as: UTF8.self)
    }

    /// A signed JSON request: the status and body, or a transport failure.
    func send(method: String, path: String, body: [String: Any]? = nil) throws -> (status: Int, body: Data) {
        guard let url = URL(string: baseURL + path) else { throw Failure(description: "Invalid URL \(baseURL)\(path)") }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = timeout
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(try authorization(method: method, path: url.path))", forHTTPHeaderField: "Authorization")
        if let body { request.httpBody = try JSONSerialization.data(withJSONObject: body) }
        return try perform(request, label: "\(method) \(path)")
    }

    /// Run `request`, blocking: the status and body, or a transport failure.
    private func perform(_ request: URLRequest, label: String) throws -> (status: Int, body: Data) {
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
            throw Failure(description: "\(label) timed out")
        }
        if let transportError { throw Failure(description: "\(label) → \(transportError)") }
        return (status, data)
    }

    /// A signed JSON request that throws on anything but 2xx.
    func request(method: String, path: String, body: [String: Any]? = nil) throws -> Data {
        let (status, data) = try send(method: method, path: path, body: body)
        guard (200...299).contains(status) else {
            throw Failure(description: "\(method) \(path) → HTTP \(status) \(String(decoding: data, as: UTF8.self).prefix(400))")
        }
        return data
    }

    // MARK: - Links

    /// The test admin's signing seed. Only the crate reads it — to sign a link from an
    /// intent, or an auth token; nothing here signs or hashes. The test server's keyring
    /// for the same admin is handed it to make the founding groups.
    private let seedHex: String

    /// The append lost the compare-and-set: re-read the chain and decide again.
    private struct HeadMoved: Error {}

    /// A chain head as the crate answers it, and as it takes one.
    private struct Head: Decodable {
        let seq: UInt64
        let hash: String
        var json: [String: Any] { ["seq": seq, "hash": hash] }
    }

    /// One stateless crate call (`mobileHubChain`), JSON in and JSON out.
    private func crate(_ op: String, _ request: [String: Any]) throws -> Data {
        var full = request
        full["op"] = op
        let json = String(decoding: try JSONSerialization.data(withJSONObject: full), as: UTF8.self)
        return Data(try mobileHubChain(requestJson: json).utf8)
    }

    private struct VerifiedUserHead: Decodable { let headSeq: UInt64; let headHash: String }

    /// The test admin's user-chain head — the head every link it signs names — as the
    /// crate verifies it from the served chain.
    private func adminUserHead() throws -> Head {
        let served = try servedSigchain(of: adminPubkeyHex)
        guard !served.isEmpty else {
            throw Failure(description: "The test admin has no user sigchain on \(baseURL), so it cannot sign a hub link (#3133). "
                + "Run: bun tests/tools/ensure-test-admin-identity.ts \(baseURL)")
        }
        let verified = try JSONDecoder().decode(VerifiedUserHead.self, from: try crate("verifySigchain", ["links": served]))
        return Head(seq: verified.headSeq, hash: verified.headHash)
    }

    /// `user`'s sigchain as the server serves it; the crate reads that shape itself.
    private func servedSigchain(of user: String) throws -> [Any] {
        let answer = try object(request(method: "GET", path: "/api/users/\(user)/sigchain"))
        return (answer["links"] as? [Any]) ?? []
    }

    /// A link the crate built and signed from `intent` on `prev` (nil for a genesis), as
    /// the test admin's device, and the head it makes. `link` is the crate's JSON object,
    /// passed on to the server as is — never read here.
    private func sign(hub: String, prev: Head?, userHead: Head,
                      intent: [String: Any]) throws -> (link: Any, head: Head) {
        let request: [String: Any] = [
            "hub": hub, "prev": prev?.json ?? NSNull(), "signerUser": adminPubkeyHex,
            "signerUserHead": userHead.json, "intent": intent,
        ]
        let answer = Data(try mobileHubChainSignWithSigningKey(
            signingKeyHex: seedHex,
            requestJson: String(decoding: try JSONSerialization.data(withJSONObject: request), as: UTF8.self)
        ).utf8)
        guard let link = try object(answer)["link"] else {
            throw Failure(description: "the crate answered no link: \(String(decoding: answer, as: UTF8.self).prefix(300))")
        }
        struct Signed: Decodable { let head: Head }
        return (link, try JSONDecoder().decode(Signed.self, from: answer).head)
    }

    /// Sign `intent` on `prev` and append it; the server's answer is the next head.
    private func append(hubId: String, prev: Head, userHead: Head, intent: [String: Any]) throws -> Head {
        let (link, _) = try sign(hub: hubId, prev: prev, userHead: userHead, intent: intent)
        let (status, data) = try send(method: "POST", path: "/api/hubs/\(hubId)/chain", body: ["link": link])
        struct Appended: Decodable { let head: Head }
        if status == 409, (try? object(data))?["code"] as? String == "chain_head_moved" { throw HeadMoved() }
        guard (200...299).contains(status), let appended = try? JSONDecoder().decode(Appended.self, from: data) else {
            throw Failure(description: "POST /api/hubs/\(hubId)/chain (\(intent["type"] ?? "?")) → HTTP \(status) \(String(decoding: data, as: UTF8.self).prefix(400))")
        }
        return appended.head
    }

    /// The bundles `hubId` can grant, with their concrete permissions (`GET /hubs/:id/bundles`).
    private func bundles(of hubId: String) throws -> [String: [String]] {
        let answer = try object(request(method: "GET", path: "/api/hubs/\(hubId)/bundles"))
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

    /// The crate's verified answer for a hub chain — its head, the bundles it defines and
    /// each member's bundles — which is what the harness decides against.
    private struct VerifiedChain: Decodable {
        struct State: Decodable {
            struct Bundle: Decodable { let bundle: String }
            struct Member: Decodable { let user: String; let bundles: [String] }
            let bundles: [Bundle]
            let members: [Member]
        }
        let head: Head
        let state: State
    }

    private struct UsersNamed: Decodable { let users: [String] }

    /// Fetch `hubId`'s chain and verify it in the crate against the user chain of every
    /// user the crate says a verifier needs — as a member's client does.
    private func verifiedChain(hubId: String) throws -> VerifiedChain {
        var links: [Any] = []
        while true {
            let page = try object(request(method: "GET", path: "/api/hubs/\(hubId)/chain?from=\(links.count + 1)"))
            let got = (page["links"] as? [Any]) ?? []
            links += got
            if (page["hasMore"] as? Bool) != true || got.isEmpty { break }
        }
        guard !links.isEmpty else { throw Failure(description: "hub \(hubId) has no authority chain") }
        let named = try JSONDecoder().decode(UsersNamed.self, from: try crate("usersNamed", ["links": links]))
        let userChains = try named.users.map(servedSigchain(of:)).filter { !$0.isEmpty }
        return try JSONDecoder().decode(VerifiedChain.self, from: try crate("verify", ["links": links, "userChains": userChains]))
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

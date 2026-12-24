import Foundation

// MARK: - OwnUserChain

/// This device's own user chain, as it last verified it, held in the Keychain beside the
/// verified head (#3729). A server restored from a backup serves a STRICT prefix of it:
/// that server is behind, not rolled back, and the links it lost are re-submitted — each
/// exactly as this device verified it, before any hub link that pins them — instead of
/// the restore being read as a rollback (`DeviceIdentityService`) or this device signing
/// on the server's older head (`HubChainService`).
struct OwnUserChain {
    let keychainService: KeychainService
    let apiService: APIService
    let cryptoService: CryptoService

    /// A user-chain link's entry hash, read as the crate reads a server record: one
    /// carrying `seqNo` by its `hash`. Every user chain this device holds or is served is
    /// the server's records (`GET /users/:pubkey/sigchain`), so anything else has no hash
    /// here, and is never a prefix of anything.
    static func linkHash(_ link: Any) -> String? {
        guard let object = link as? [String: Any], object["seqNo"] != nil else { return nil }
        return object["hash"] as? String
    }

    /// Whether `short` is a prefix of `long`: the same links by entry hash, as far as `short` reaches.
    static func isPrefix(_ short: [Any], of long: [Any]) -> Bool {
        short.count <= long.count && short.indices.allSatisfy { linkHash(short[$0]) != nil && linkHash(short[$0]) == linkHash(long[$0]) }
    }

    /// The held chain and its user, or nil when none was recorded. An unreadable record
    /// throws: "no held chain" is never a stand-in for one that could not be read.
    func held() throws -> (user: String, links: [Any])? {
        guard let data = try keychainService.retrieve(key: KeychainKey.ownUserChain) else { return nil }
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let user = object["user"] as? String, let links = object["links"] as? [Any] else {
            throw Unreadable()
        }
        return (user, links)
    }

    struct Unreadable: Error {}

    /// The server's chain does not extend the one this device verified, even after the
    /// links it lost were re-submitted: a rollback or a rewrite, never signed over.
    struct NotExtended: Error, CustomStringConvertible {
        var description: String { "The server's sigchain does not extend the chain this device verified" }
    }

    /// Throw unless `served` extends the chain held for `user` — or, where no chain is held
    /// for them, the head this device recorded (`KeychainKey.sigchainHead`).
    func assertExtends(user: String, served: [Any]) throws {
        if let current = try held(), current.user.lowercased() == user.lowercased() {
            if !Self.isPrefix(current.links, of: served) { throw NotExtended() }
            return
        }
        guard let stored = try keychainService.retrieveString(key: KeychainKey.sigchainHead) else { return }
        let parts = stored.split(separator: ":").map(String.init)
        guard parts.count == 3, parts[0].lowercased() == user.lowercased() else { return }
        guard let seq = Int(parts[1]), seq >= 1, seq <= served.count, Self.linkHash(served[seq - 1]) == parts[2] else {
            throw NotExtended()
        }
    }

    /// Hold `links` — `user`'s chain, just verified to its last link — when it extends the
    /// chain held for that user: the record never moves backwards or sideways.
    func store(user: String, links: [Any]) throws {
        if let current = try held(), current.user.lowercased() == user.lowercased(), !Self.isPrefix(current.links, of: links) { return }
        let object: [String: Any] = ["user": user, "links": links]
        try keychainService.store(key: KeychainKey.ownUserChain, data: try JSONSerialization.data(withJSONObject: object))
    }

    /// The links of `user`'s chain the server lost: `served` is a strict prefix of the held
    /// chain. Empty when the server is not behind — it reaches the held head, or it is
    /// something else entirely (a rewrite), which the caller's own guard refuses.
    func lost(user: String, served: [Any]) throws -> [Any] {
        guard let own = try held(), own.user.lowercased() == user.lowercased(),
              served.count < own.links.count, Self.isPrefix(served, of: own.links) else { return [] }
        return Array(own.links[served.count...])
    }

    /// Re-submit, in order, the links of `user`'s chain the server lost. The server
    /// re-checks each one exactly as it checks a new link. Returns whether any were.
    @discardableResult
    func resubmitLost(user: String, served: [Any]) async throws -> Bool {
        let lost = try lost(user: user, served: served)
        for link in lost {
            let (status, reply) = try await apiService.rawRequest(
                method: "POST", path: "/api/users/\(user)/sigchain", body: try resubmission(link)
            )
            guard status == 201 || status == 200 else { throw APIError.requestFailed(statusCode: status, body: reply) }
        }
        return !lost.isEmpty
    }

    /// Replay the links of ANY member's chain the server lost (#3729), up to `upTo`:
    /// `held` is the chain this device verified the hub with, `served` the server's copy.
    /// Only a strict prefix is replayed — a server that reaches `upTo` is not behind, and
    /// one that differs is rewriting, which the hub verification refuses. Each link goes
    /// up as a replay (`replay: true`), exactly as this device verified it: the server
    /// accepts it from a member whose hub names `user`, and re-checks it as it checks any
    /// link. A member's device may be gone after a restore, and a hub link that pins its
    /// lost head would otherwise wait on it for good. Returns how many were replayed.
    @discardableResult
    func replayLost(user: String, held: [Any], upTo: Int, served: [Any]) async throws -> Int {
        let want = min(upTo, held.count)
        guard served.count < want, Self.isPrefix(served, of: held) else { return 0 }
        for link in held[served.count..<want] {
            let (status, reply) = try await apiService.rawRequest(
                method: "POST", path: "/api/users/\(user)/sigchain", body: try resubmission(link, replay: true)
            )
            guard status == 201 || status == 200 else { throw APIError.requestFailed(statusCode: status, body: reply) }
        }
        return want - served.count
    }

    /// The append body that re-submits a held link, as the crate makes it
    /// (`sigchainAppendBody`): every signed field exactly as this device verified it. This
    /// device never reads or assembles a signed field (#3133). A link that does not carry
    /// its own hash and signature, or one the append route cannot take, is refused by the
    /// crate and throws — it is never re-built or re-signed.
    private func resubmission(_ link: Any, replay: Bool = false) throws -> String {
        let request: [String: Any] = ["op": "sigchainAppendBody", "link": link]
        let answer = try cryptoService.hubChainCall(
            requestJson: String(decoding: try JSONSerialization.data(withJSONObject: request), as: UTF8.self)
        )
        guard let object = try JSONSerialization.jsonObject(with: Data(answer.utf8)) as? [String: Any],
              var body = object["body"] as? [String: Any] else { throw NoAppendBody() }
        if replay { body["replay"] = true }
        return String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self)
    }

    struct NoAppendBody: Error {}
}

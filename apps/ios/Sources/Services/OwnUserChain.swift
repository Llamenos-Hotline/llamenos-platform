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

    /// A user-chain link's entry hash, in the server's shape (`hash`) or the crate's (`entryHash`).
    static func linkHash(_ link: Any) -> String? {
        guard let object = link as? [String: Any] else { return nil }
        return (object["entryHash"] as? String) ?? (object["hash"] as? String)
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

    /// Hold `links` — `user`'s chain, just verified to its last link — unless a longer
    /// chain of the same user is held already: the record never moves backwards.
    func store(user: String, links: [Any]) throws {
        if let current = try held(), current.user.lowercased() == user.lowercased(), current.links.count > links.count { return }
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
        for case let link as [String: Any] in lost {
            var body: [String: Any] = [:]
            for key in ["seqNo", "linkType", "payload", "signature", "prevHash", "hash", "signerDeviceId", "signerPubkey", "timestamp"] {
                if let value = link[key], !(value is NSNull) { body[key] = value }
            }
            let (status, reply) = try await apiService.rawRequest(
                method: "POST", path: "/api/users/\(user)/sigchain",
                body: String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self)
            )
            guard status == 201 || status == 200 else { throw APIError.requestFailed(statusCode: status, body: reply) }
        }
        return !lost.isEmpty
    }
}

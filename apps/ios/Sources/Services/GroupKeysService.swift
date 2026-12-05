import Foundation

/// Format-2 group keys on iOS (#2961; wire spec §2.7–§2.9) — the same model as
/// desktop's `src/client/lib/group-keys.ts`.
///
/// The keyring lives in Rust (`CryptoService.v2Call`): epoch and thread-key
/// secrets never enter Swift. This service keeps it in step with the hub chain:
///
/// - every verification of a hub's chain (`HubChainService.load`, the one entry
///   point) loads that chain into the keyring and adopts the grants addressed to
///   this device — in EVERY member hub, not only the one on screen (multi-hub
///   axiom); a new epoch is adopted on the chain event, never at the next unlock
///   (#2831);
/// - each grant passes all four checks in the crate; a refused one is a visible
///   alert, never a silent skip (#2961 A2);
/// - sealing goes to the declared groups' CURRENT epochs per the chain, and a
///   forked hub refuses (the crate's `chain_fork`).
final class GroupKeysService: @unchecked Sendable {
    /// A grant the crate refused, by its closed code (#2961 A2).
    struct KeyAlert: Decodable, Sendable, Equatable {
        let hub: String
        let group: String
        let epoch: Int
        let code: String
        let detail: String
    }

    /// The document types of the hub vocabulary sealed to `members` (`HUB_VALUE_TYPE`).
    enum HubValueType: String, Sendable {
        case tag
        case team
        case role = "hub-role"
    }

    /// The definition version hub-vocabulary documents are written under (`HUB_VALUE_SCHEMA_VERSION`).
    static let hubValueSchemaVersion = 1
    /// The `members` group: every user holding a role grant in the hub (#2961 decision 1).
    static let members: [String: Any] = ["kind": "purpose", "subject": "members"]

    private let apiService: APIService
    private let cryptoService: CryptoService
    private let lock = NSLock()
    private var alerts: [String: [KeyAlert]] = [:]
    /// The hubs whose chain the keyring has loaded this session.
    private var loaded: Set<String> = []

    init(apiService: APIService, cryptoService: CryptoService) {
        self.apiService = apiService
        self.cryptoService = cryptoService
    }

    /// The grant alerts of the last adoption in `hubId`.
    func keyAlerts(hubId: String) -> [KeyAlert] {
        lock.withLock { alerts[hubId] ?? [] }
    }

    /// Whether the keyring has loaded `hubId`'s chain this session. A hub it has not
    /// loaded yet is not a hub without keys.
    func isLoaded(hubId: String) -> Bool {
        lock.withLock { loaded.contains(hubId) }
    }

    /// Forget every hub's alerts and loaded state. Called on lock, wipe and logout
    /// (`AppState`): locking zeroizes the keyring in Rust, so what is kept here goes too.
    func reset() {
        lock.withLock {
            alerts.removeAll()
            loaded.removeAll()
        }
    }

    /// One `(group, epoch)` this device holds.
    struct HeldEpoch: Decodable, Sendable, Equatable {
        let group: String
        let epoch: Int
    }

    private struct Held: Decodable { let held: [HeldEpoch] }

    /// The epochs this device holds in `hubId`. Empty = "waiting for an admin to
    /// finish setup" (#2961 Model 5, #1105).
    func heldEpochs(hubId: String) -> [HeldEpoch] {
        guard let data = try? cryptoService.v2Call(["op": "heldEpochs", "hub": hubId]),
              let held = try? JSONDecoder().decode(Held.self, from: data) else { return [] }
        return held.held
    }

    private struct Adopted: Decodable { let alerts: [KeyAlert] }

    /// Load a just-verified chain into the keyring and adopt this device's grants.
    /// `chain` is exactly the input the crate verified (`links`, `userChains`,
    /// `anchor`). Called by `HubChainService` inside the hub's serialised section.
    func sync(hubId: String, chain: [String: Any]) async throws {
        guard cryptoService.isUnlocked else { return }
        _ = try cryptoService.v2Call(["op": "loadHub", "chain": chain])
        let (status, body) = try await apiService.rawRequest(
            method: "GET", path: APIService.hubPath(hubId, "/api/keys/grants"), body: nil
        )
        guard status == 200,
              let response = try JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any],
              let grants = response["grants"] as? [Any] else {
            throw APIError.requestFailed(statusCode: status, body: body)
        }
        let adopted = try JSONDecoder().decode(
            Adopted.self, from: try cryptoService.v2Call(["op": "adoptGrants", "hub": hubId, "grants": grants])
        )
        #if DEBUG
        if !adopted.alerts.isEmpty {
            print("[group-keys] hub \(hubId): \(adopted.alerts.count) grant(s) refused: \(adopted.alerts.map(\.code))")
        }
        #endif
        lock.withLock {
            alerts[hubId] = adopted.alerts
            loaded.insert(hubId)
        }
    }

    /// The next `group_epoch` link that creates THIS user's own user group, or nil once
    /// it exists. A user group's epochs are signed by its subject's own device (§5.6),
    /// so every member's client runs this, not an admin's. A claim or a transfer seals a
    /// thread to the assignee's user group. Until it exists, the server refuses one to
    /// this user (`assignee_has_no_user_group`).
    func nextOwnUserGroupLink(hubId: String, state: HubChainState, signerUserHead: HubChainService.Head) throws -> Any? {
        guard let me = cryptoService.signingPubkeyHex else { return nil }
        if state.groups.contains(where: { $0.kind.rawValue == "user" && $0.subject == me }) { return nil }
        return try JSONSerialization.jsonObject(with: try cryptoService.v2Call([
            "op": "rotateGroup",
            "hub": hubId,
            "signerUserHead": ["seq": signerUserHead.seq, "hash": signerUserHead.hash],
            "target": ["kind": "user", "subject": me],
            "reason": "create",
        ]))
    }

    /// The route takes at most this many grants a request.
    private static let grantBatch = 500

    /// The pending-grant job (#2961 Model 5): grant every epoch this device holds and
    /// may grant to every member device (and the escrow key) that has none. An admin
    /// grants the purpose groups, and every member grants its own user group. The crate
    /// decides which epochs this signer may grant. Returns how many the server stored.
    @discardableResult
    func grantPendingEpochs(hubId: String) async throws -> Int {
        let (status, body) = try await apiService.rawRequest(
            method: "GET", path: APIService.hubPath(hubId, "/api/keys/grants/index"), body: nil
        )
        guard status == 200,
              let index = try JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any] else {
            throw APIError.requestFailed(statusCode: status, body: body)
        }
        let answer = try JSONSerialization.jsonObject(with: try cryptoService.v2Call([
            "op": "pendingGrants", "hub": hubId, "existing": index["existing"] ?? [Any](),
        ])) as? [String: Any]
        let grants = answer?["grants"] as? [Any] ?? []
        var stored = 0
        var start = 0
        while start < grants.count {
            let batch = Array(grants[start..<min(start + Self.grantBatch, grants.count)])
            start += Self.grantBatch
            let (code, reply) = try await apiService.rawRequest(
                method: "POST", path: APIService.hubPath(hubId, "/api/keys/grants"),
                body: String(decoding: try JSONSerialization.data(withJSONObject: ["grants": batch]), as: UTF8.self)
            )
            guard (200..<300).contains(code) else { throw APIError.requestFailed(statusCode: code, body: reply) }
            let response = try JSONSerialization.jsonObject(with: Data(reply.utf8)) as? [String: Any]
            stored += response?["stored"] as? Int ?? 0
        }
        return stored
    }

    private static func doc(hubId: String, type: HubValueType, docId: String) -> [String: Any] {
        ["hub": hubId, "typeRef": type.rawValue, "doc": docId, "schemaVersion": hubValueSchemaVersion]
    }

    private static func jsonObject<T: Encodable>(_ value: T) throws -> Any {
        try JSONSerialization.jsonObject(with: try JSONEncoder().encode(value))
    }

    private static func hex(_ data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    private static func bytes(hex: String) -> Data? {
        var data = Data(capacity: hex.count / 2)
        var index = hex.startIndex
        while index < hex.endIndex {
            let next = hex.index(index, offsetBy: 2, limitedBy: hex.endIndex) ?? hex.endIndex
            guard let byte = UInt8(hex[index..<next], radix: 16) else { return nil }
            data.append(byte)
            index = next
        }
        return data
    }

    private struct Opened: Decodable { let plaintextHex: String }

    /// Seal a hub-vocabulary value as the `hub` tier of `(hub, type, docId)` to the
    /// `members` group's current epoch: a fresh DEK every write (D5).
    func sealHubValue<T: Encodable>(hubId: String, type: HubValueType, docId: String, value: T) throws -> HubTier {
        let request: [String: Any] = [
            "op": "sealTier",
            "doc": Self.doc(hubId: hubId, type: type, docId: docId),
            "tier": "hub",
            "plaintextHex": Self.hex(try JSONEncoder().encode(value)),
            "groups": [Self.members],
        ]
        return try JSONDecoder().decode(HubTier.self, from: try cryptoService.v2Call(request))
    }

    /// Open a hub-vocabulary value, or `nil` when this device holds no epoch that
    /// opens it yet ("waiting for an admin to finish setup").
    func openHubValue<T: Decodable>(_ type: T.Type, hubId: String, valueType: HubValueType, docId: String, sealed: StoredSealedTier) -> T? {
        do {
            let request: [String: Any] = [
                "op": "openTier",
                "format": sealed.format,
                "doc": Self.doc(hubId: hubId, type: valueType, docId: docId),
                "tier": "hub",
                "blob": sealed.blob,
                "headers": try Self.jsonObject(sealed.headers),
            ]
            let opened = try JSONDecoder().decode(Opened.self, from: try cryptoService.v2Call(request))
            guard let plaintext = Self.bytes(hex: opened.plaintextHex) else { return nil }
            return try JSONDecoder().decode(T.self, from: plaintext)
        } catch {
            #if DEBUG
            print("[group-keys] hub \(hubId): \(valueType.rawValue) \(docId) is not readable on this device: \(error)")
            #endif
            return nil
        }
    }
}

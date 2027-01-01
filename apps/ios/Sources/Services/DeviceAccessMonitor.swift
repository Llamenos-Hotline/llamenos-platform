import Foundation

// MARK: - DeviceAccessMonitor

/// Notices when the server stops accepting this device (#3945).
///
/// A revoked device's signing key authenticates nothing: the server answers every
/// request it signs with 401. Since #2173 a 401 is always the server refusing the
/// credentials; an auth backend it cannot reach answers 503. A 401 alone still ends
/// nothing here, because the server also answers 401 to a fresh identity it does not
/// know yet: one created before an admin adds it, or after "continue without
/// enrolling". That identity must keep its keys.
///
/// History tells the two apart. If the server accepted a key before and now refuses
/// it, that key's access was withdrawn: the device was revoked, or the account was
/// deactivated or removed. The monitor stores the signing key the server last answered
/// with a 2xx on `GET /api/auth/me`. Only that answer counts: requests to public routes
/// (`/api/config`) carry a signature too, and their 2xx says nothing about whether the
/// server knows the key. It reports a 401 only when the request was signed by that same
/// key, so a new identity never inherits an old acceptance.
///
/// The monitor decides nothing itself. One 401 can be a replayed token: a retry of a
/// request whose nonce the server already used. So its owner re-checks with a fresh
/// signed request before it asks the user to sign in again
/// (`AppState.confirmDeviceAccess`).
final class DeviceAccessMonitor: @unchecked Sendable {

    /// The authenticated route whose 2xx proves the server knows the signing key.
    static let acceptingPath = "/api/auth/me"

    private let lock = NSLock()
    private let save: @Sendable (String) -> Void
    private var acceptedSigner: String?

    /// Called, on whatever thread the response arrived, for each 401 to a request
    /// signed by a key the server had accepted.
    var onRefusal: (@Sendable () -> Void)?

    /// - Parameters:
    ///   - load: the key the server last accepted, as stored (nil if none).
    ///   - save: stores a newly accepted key. Production keeps it in the Keychain, which
    ///     logout clears.
    init(load: () -> String?, save: @escaping @Sendable (String) -> Void) {
        self.acceptedSigner = load()
        self.save = save
    }

    /// The monitor production uses: the accepted key lives in the Keychain, under
    /// `KeychainKey.acceptedSigningPubkey`, which `AuthService.logout()` deletes.
    convenience init(keychain: KeychainService) {
        self.init(
            load: {
                (try? keychain.retrieve(key: KeychainKey.acceptedSigningPubkey))
                    .flatMap { String(data: $0, encoding: .utf8) }
            },
            save: { signer in
                try? keychain.store(key: KeychainKey.acceptedSigningPubkey, data: Data(signer.utf8))
            }
        )
    }

    /// Forget the accepted key: the identity it belonged to is being removed (#4295). Waits for
    /// an answer being recorded, so what that answer saved is there for the Keychain delete
    /// that follows.
    func reset() {
        lock.withLock { acceptedSigner = nil }
    }

    /// Record the server's answer to a request to `path` signed by `signer`. Only a real
    /// server response belongs here.
    ///
    /// `isCurrent` says whether the identity that sent the request is still here. It is asked
    /// under the lock ``reset()`` takes: an answer arriving after a removal would otherwise
    /// write the removed key back to the Keychain.
    func record(status: Int, signer: String, path: String, isCurrent: () -> Bool = { true }) {
        let refused: Bool = lock.withLock {
            guard isCurrent() else { return false }
            switch status {
            case 200...299:
                if path == Self.acceptingPath && acceptedSigner != signer {
                    acceptedSigner = signer
                    save(signer)
                }
                return false
            case 401:
                return acceptedSigner == signer
            default:
                return false
            }
        }
        if refused { onRefusal?() }
    }

    /// The signer of a request, read from the `Authorization: Bearer {json}` token this
    /// app attaches, or nil for a request that carries none.
    static func signer(of request: URLRequest) -> String? {
        guard let header = request.value(forHTTPHeaderField: "Authorization"),
              header.hasPrefix("Bearer "),
              let json = String(header.dropFirst("Bearer ".count)).data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: json) as? [String: Any],
              let pubkey = object["pubkey"] as? String
        else { return nil }
        return pubkey
    }
}

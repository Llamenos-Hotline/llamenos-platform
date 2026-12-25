import CryptoKit
import Foundation
import LocalAuthentication
import Security

// MARK: - KeychainError

enum KeychainError: LocalizedError {
    case storeFailed(OSStatus)
    case updateFailed(OSStatus)
    case retrieveFailed(OSStatus)
    case encodingFailed
    case decodingFailed

    var errorDescription: String? {
        switch self {
        case .storeFailed(let status):
            return "Keychain store failed with status \(status)"
        case .updateFailed(let status):
            return "Keychain update failed with status \(status)"
        case .retrieveFailed(let status):
            return "Keychain retrieve failed with status \(status)"
        case .encodingFailed:
            return "Failed to encode data for Keychain storage"
        case .decodingFailed:
            return "Failed to decode data from Keychain"
        }
    }
}

// MARK: - Keychain Keys

/// Well-known Keychain account keys for Llamenos data.
enum KeychainKey {
    static let encryptedKeys = "encrypted-keys"
    static let hubURL = "hub-url"
    static let deviceID = "device-id"
    static let biometricEnabled = "biometric-enabled"
    static let pinHash = "pin-verification"
    static let biometricPIN = "biometric-pin"
    static let pinLockoutAttempts = "pin-lockout-attempts"
    static let pinLockoutUntil = "pin-lockout-until"
    /// `user:seq:hash` of the last user-sigchain head this device verified (#2496).
    /// A served chain that does not extend it is refused, never re-initialised.
    static let sigchainHead = "sigchain-head"
    /// `{hubId: {seq, hash}}`: the hub-chain head this device last verified per hub
    /// (#2963). A served chain that does not contain it is a fork; sealing stops.
    static let hubChainAnchors = "hub-chain-anchors"
    /// `{hubId: [grant]}`: this user's own format-2 grants the server has not stored
    /// yet (#2961) — the durable copy of a fresh epoch's secret, each HPKE-sealed to a
    /// device key, re-adopted on every verification until the upload succeeds.
    static let groupKeyGrantOutbox = "group-key-grant-outbox"
    /// The erasure-revoke notices no admin has dismissed yet, per hub (#3247).
    static let groupKeyErasureRevoked = "group-key-erasure-revoked"
    /// Prefix of `hub-chain-held:<hubId>`: the links of the hub's chain this device
    /// last verified, from genesis (#3717). Proves a restored server merely behind.
    static let hubChainHeldPrefix = "hub-chain-held:"
    /// `{user, links}`: this device's own user chain as it last verified it (#3729). A
    /// server restored from a backup serves a strict prefix of it; the lost links are
    /// re-submitted from here (`OwnUserChain`).
    static let ownUserChain = "own-user-chain"
    /// The signing key the server last accepted on `GET /api/auth/me` (#3945). A 401 to
    /// that key means its access was withdrawn (`DeviceAccessMonitor`).
    static let acceptedSigningPubkey = "accepted-signing-pubkey"
    /// The Keychain copy of a ``PendingWipe`` record (#4075), kept under
    /// ``KeychainService/pendingWipeService``, never under the app's own service.
    static let pendingWipe = "pending-wipe"
}

// MARK: - KeychainService

/// Secure storage backed by iOS Keychain Services. All items are scoped to the
/// `org.llamenos.hotline` service identifier and restricted to
/// `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` — they do not sync to iCloud
/// Keychain or migrate to new devices.
final class KeychainService: @unchecked Sendable {
    private let service = "org.llamenos.hotline"

    /// Deletes the Keychain items a query matches. Tests replace it to make a delete fail.
    var secItemDelete: (CFDictionary) -> OSStatus = { SecItemDelete($0) }
    /// Reads the Keychain item a query matches, for ``retrieve(key:)``. Tests replace it to make
    /// a read fail.
    var secItemCopyMatching: (CFDictionary, UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus = {
        SecItemCopyMatching($0, $1)
    }

    /// Runs a delete, and once more if it fails. Answers whether the items are gone (a delete
    /// that finds nothing has left nothing behind). A wipe, logout or reset whose delete did
    /// not take must never be reported as done: the PIN-encrypted keys may still be on the
    /// device (#4065).
    private func deleteItems(_ query: [String: Any]) -> Bool {
        for _ in 0..<2 {
            let status = secItemDelete(query as CFDictionary)
            if status == errSecSuccess || status == errSecItemNotFound { return true }
        }
        return false
    }

    /// Store data in the Keychain. If an item with the same key already exists, it is updated.
    ///
    /// - Parameters:
    ///   - key: The account identifier for this item.
    ///   - data: The raw bytes to store.
    ///   - biometric: If true, the item requires biometric authentication (Face ID / Touch ID)
    ///     to retrieve. Uses `.biometryCurrentSet` so re-enrollment invalidates the item.
    func store(key: String, data: Data, biometric: Bool = false) throws {
        // Build base query
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecValueData as String: data,
        ]

        // Explicitly disable iCloud Keychain sync — all items are device-only.
        query[kSecAttrSynchronizable as String] = kCFBooleanFalse!

        if biometric {
            var error: Unmanaged<CFError>?
            guard let access = SecAccessControlCreateWithFlags(
                nil,
                kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                .biometryCurrentSet,
                &error
            ) else {
                throw KeychainError.storeFailed(errSecParam)
            }
            query[kSecAttrAccessControl as String] = access
        } else {
            query[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        }

        let addStatus = SecItemAdd(query as CFDictionary, nil)

        if addStatus == errSecDuplicateItem {
            // Item exists — update it. Build a lookup query without the value or access control.
            let lookupQuery: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: key,
                kSecAttrSynchronizable as String: kSecAttrSynchronizableAny,
            ]

            var updateAttributes: [String: Any] = [
                kSecValueData as String: data,
                // Ensure synchronizable remains false on updates too.
                kSecAttrSynchronizable as String: kCFBooleanFalse!,
            ]

            // Re-apply access control on update if biometric is requested.
            if biometric {
                var error: Unmanaged<CFError>?
                if let access = SecAccessControlCreateWithFlags(
                    nil,
                    kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                    .biometryCurrentSet,
                    &error
                ) {
                    updateAttributes[kSecAttrAccessControl as String] = access
                }
            } else {
                updateAttributes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            }

            let updateStatus = SecItemUpdate(lookupQuery as CFDictionary, updateAttributes as CFDictionary)
            guard updateStatus == errSecSuccess else {
                throw KeychainError.updateFailed(updateStatus)
            }
        } else if addStatus != errSecSuccess {
            throw KeychainError.storeFailed(addStatus)
        }
    }

    /// Retrieve data from the Keychain. Returns nil if no item exists for the given key.
    /// If the item was stored with biometric protection, the system will prompt for
    /// Face ID / Touch ID automatically.
    func retrieve(key: String) throws -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]

        var result: AnyObject?
        let status = secItemCopyMatching(query as CFDictionary, &result)

        if status == errSecItemNotFound {
            return nil
        }

        guard status == errSecSuccess else {
            throw KeychainError.retrieveFailed(status)
        }

        return result as? Data
    }

    /// Delete an item from the Keychain. No error if the item does not exist. Answers whether
    /// it is gone; a delete that fails is tried once more first.
    @discardableResult
    func delete(key: String) -> Bool {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
        return deleteItems(query)
    }

    /// Delete every item whose account name starts with `prefix` — for records kept
    /// one per id (`hub-chain-held:<hubId>`), whose names no fixed list can hold.
    /// Reads account names only, never an item's data, so no biometric prompt.
    /// Answers whether they are all gone (nothing found counts as gone).
    @discardableResult
    func delete(accountPrefix prefix: String) -> Bool {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecReturnAttributes as String: true,
            kSecMatchLimit as String: kSecMatchLimitAll,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return true }
        guard status == errSecSuccess, let items = result as? [[String: Any]] else { return false }
        var allGone = true
        for item in items {
            if let account = item[kSecAttrAccount as String] as? String, account.hasPrefix(prefix) {
                allGone = delete(key: account) && allGone
            }
        }
        return allGone
    }

    /// Delete the hub chains this device verified: the anchors (hub ids and heads)
    /// and every held chain. The held links name each hub's members and their roles,
    /// so a device that is signed out or wiped must not keep them (#3717).
    /// Answers whether they are all gone.
    @discardableResult
    func deleteHubChainRecords() -> Bool {
        // Every delete runs, whatever an earlier one answered.
        [
            delete(key: KeychainKey.hubChainAnchors),
            delete(accountPrefix: KeychainKey.hubChainHeldPrefix),
            // The user chains held beside them name devices too (#3729).
            delete(key: KeychainKey.ownUserChain),
        ].allSatisfy { $0 }
    }

    /// Destroy all Keychain items for this app. Called during device wipe sequence.
    func wipeAll() {
        let keys = [
            KeychainKey.encryptedKeys,
            KeychainKey.hubURL,
            KeychainKey.deviceID,
            KeychainKey.biometricEnabled,
            KeychainKey.pinHash,
            KeychainKey.biometricPIN,
            KeychainKey.pinLockoutAttempts,
            KeychainKey.pinLockoutUntil,
            KeychainKey.sigchainHead,
        ]
        for key in keys {
            delete(key: key)
        }
        deleteHubChainRecords()
    }

    // MARK: - Pending wipe (#4065, #4075)

    /// The marker for a wipe whose delete has not taken. Tests point it at a temporary file.
    var pendingWipe: PendingWipe = .app

    /// The service the Keychain copy of the pending-wipe record is kept under. It is not the
    /// app's own service, so the very delete that a wipe runs (``deleteAll()``) can never take
    /// the record with it part-way, and the record is removed only once that delete has taken.
    static let pendingWipeService = "org.llamenos.hotline.pending-wipe"

    /// The account of the Keychain copy of the pending-wipe record. Tests point it at their own.
    var pendingWipeAccount = KeychainKey.pendingWipe

    /// What ``identityFingerprint()`` answers when no identity is stored.
    static let noIdentity = "none"
    /// What a wipe records when the identity it is for could not be read: it is owed for
    /// whatever identity is stored, until a delete takes.
    static let unknownIdentity = "unknown"

    /// A wipe owed in this run whose record could not be written: no unlock goes ahead in this
    /// run either way.
    private var unrecordedWipe: String?

    /// Names the identity stored here, for ``PendingWipe``: a SHA-256 of its PIN-encrypted keys
    /// (already ciphertext, so the hash says nothing about the user), or ``noIdentity``. A new
    /// identity has new keys, so it never matches the one a wipe was for. Nil when the Keychain
    /// cannot be read: that is never taken to mean "no identity".
    func identityFingerprint() -> String? {
        do {
            guard let keys = try retrieve(key: KeychainKey.encryptedKeys) else { return Self.noIdentity }
            return SHA256.hash(data: keys).map { String(format: "%02x", $0) }.joined()
        } catch {
            return nil
        }
    }

    private var pendingWipeItemQuery: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.pendingWipeService,
            kSecAttrAccount as String: pendingWipeAccount,
        ]
    }

    /// Records, as a Keychain item, a wipe of `identity` (#4075). Deleting the app removes the
    /// Library file (``PendingWipe``) but not the Keychain, which keeps the keys; this copy
    /// keeps the wipe owed across a reinstall. A write can succeed where a delete failed.
    /// Readable after the first unlock since boot, so a launch in the background can see it.
    /// Answers whether it was written.
    @discardableResult
    func recordPendingWipeItem(identity: String) -> Bool {
        let data = Data(identity.utf8)
        var add = pendingWipeItemQuery
        add[kSecValueData as String] = data
        add[kSecAttrSynchronizable as String] = kCFBooleanFalse!
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(add as CFDictionary, nil)
        if status == errSecSuccess { return true }
        guard status == errSecDuplicateItem else { return false }
        let update: [String: Any] = [kSecValueData as String: data]
        return SecItemUpdate(pendingWipeItemQuery as CFDictionary, update as CFDictionary) == errSecSuccess
    }

    /// The Keychain copy of the pending-wipe record.
    func pendingWipeItem() -> PendingWipeItem {
        var query = pendingWipeItemQuery
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        let status = secItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return .absent }
        guard status == errSecSuccess, let data = result as? Data else { return .unreadable }
        return .recorded(String(decoding: data, as: UTF8.self))
    }

    /// Removes the Keychain copy of the pending-wipe record. Answers whether it is gone.
    @discardableResult
    func clearPendingWipeItem() -> Bool {
        deleteItems(pendingWipeItemQuery)
    }

    /// Whether a panic or remote wipe of the identity stored now is still owed: no unlock may
    /// go ahead while it is. Both copies of the record are read, the Library file and the
    /// Keychain item, so a reinstall (which removes only the file) leaves the wipe owed. A
    /// record naming another identity that IS stored is left from a wipe that took (only the
    /// record's removal did not), and is dropped here, never acted on. Keys that cannot be read
    /// cannot tell the two apart: the answer is ``OwedWipe/undetermined``, never ``OwedWipe/owed``.
    /// A launch while the device is locked reads the record (readable after the first unlock)
    /// but not the keys, and a stale record must never delete an identity created since; the
    /// unlock path reads the keys and reaches the real answer.
    func owedWipe() -> OwedWipe {
        let onDisk = pendingWipe.recordedIdentity
        let inKeychain = pendingWipeItem()
        var keychainRecord: String?
        if case .recorded(let recorded) = inKeychain { keychainRecord = recorded }
        guard onDisk != nil || keychainRecord != nil || unrecordedWipe != nil else {
            // No record could be read. A Keychain item that cannot be read may still name the
            // keys stored here: nothing unlocks, but a failed read deletes nothing.
            return inKeychain == .unreadable ? .undetermined : .notOwed
        }
        guard let current = identityFingerprint() else { return .undetermined }
        // With no identity stored, the delete is run again (harmless on an empty Keychain) and
        // only its success clears the record: items besides the keys may still be there.
        func owed(_ recorded: String) -> Bool {
            recorded == current || recorded == Self.unknownIdentity || current == Self.noIdentity
        }
        // Each record is judged on its own, and only one shown stale is dropped.
        var outstanding = false
        if let recorded = unrecordedWipe {
            if owed(recorded) { outstanding = true } else { unrecordedWipe = nil }
        }
        if let recorded = onDisk {
            if owed(recorded) { outstanding = true } else { pendingWipe.clear() }
        }
        if let recorded = keychainRecord {
            if owed(recorded) { outstanding = true } else { clearPendingWipeItem() }
        }
        if outstanding { return .owed }
        return inKeychain == .unreadable ? .undetermined : .notOwed
    }

    /// The Keychain step of a panic or remote wipe, on every path that runs or finishes one
    /// (``WipeService/wipeAll()``, a launch, an unlock, creating an identity): every key
    /// service, the app's own (``deleteAll()``) and the wake key's (``deleteWakeKey()``). The
    /// record is written ahead, to Library and to the Keychain (so a delete that fails, or a
    /// process that ends part-way, is retried at the next launch and before every unlock, a
    /// reinstall included), and removed once every delete has taken.
    func deleteAllForWipe() -> Bool {
        let doomed = identityFingerprint() ?? Self.unknownIdentity
        pendingWipe.record(identity: doomed)
        recordPendingWipeItem(identity: doomed)
        // Both deletes run, whatever the first answered.
        guard [deleteAll(), deleteWakeKey()].allSatisfy({ $0 }) else {
            // The keys are still here: name them, if they can be read now. A record that cannot
            // be written in either place still refuses every unlock in this run.
            let named = identityFingerprint() ?? doomed
            let onDisk = pendingWipe.record(identity: named)
            let inKeychain = recordPendingWipeItem(identity: named)
            if !onDisk || !inKeychain { unrecordedWipe = named }
            return false
        }
        unrecordedWipe = nil
        pendingWipe.clear()
        // A record whose removal fails names keys that are gone: with no identity stored it
        // re-runs the (harmless) delete, and beside a new identity it is dropped as stale.
        clearPendingWipeItem()
        return true
    }

    /// Deletes the wake private key (``WakeKeychain``), kept under its own service so the
    /// notification service extension can read it: in every access group the app holds (the
    /// shared one and the legacy one), synced or not. Left behind, it still opens the wake
    /// payloads sent to this device. Answers whether it is gone.
    private func deleteWakeKey() -> Bool {
        deleteItems([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: WakeKeychain.service,
            kSecAttrSynchronizable as String: kSecAttrSynchronizableAny,
        ])
    }

    /// Delete all items for this service. Used during account reset / logout. Answers whether
    /// they are gone; a delete that fails is tried once more first.
    @discardableResult
    func deleteAll() -> Bool {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
        ]
        return deleteItems(query)
    }

    // MARK: - Typed Convenience Methods

    /// Store a Codable value as JSON in the Keychain.
    func storeJSON<T: Encodable>(_ value: T, key: String, biometric: Bool = false) throws {
        let data = try JSONEncoder().encode(value)
        try store(key: key, data: data, biometric: biometric)
    }

    /// Retrieve and decode a JSON-encoded Codable value from the Keychain.
    func retrieveJSON<T: Decodable>(_ type: T.Type, key: String) throws -> T? {
        guard let data = try retrieve(key: key) else { return nil }
        return try JSONDecoder().decode(T.self, from: data)
    }

    // MARK: - Biometric PIN Storage (C5)

    /// Store a PIN behind biometric-protected Keychain item.
    /// The item requires Face ID / Touch ID to retrieve, using `.biometryCurrentSet`
    /// so re-enrollment invalidates the stored PIN (user must re-enter PIN after
    /// changing biometrics).
    func storePINForBiometric(_ pin: String) throws {
        guard let data = pin.data(using: .utf8) else {
            throw KeychainError.encodingFailed
        }
        try store(key: KeychainKey.biometricPIN, data: data, biometric: true)
    }

    /// Retrieve the PIN using a pre-authenticated LAContext (from biometric evaluation).
    ///
    /// Pass the `LAContext` returned after a successful `evaluatePolicy` call.
    /// Using `kSecUseAuthenticationContext` prevents the Keychain from triggering a
    /// second biometric challenge — the caller already authenticated.
    ///
    /// Returns nil if no biometric PIN is stored or the context is invalid.
    /// Throws on unexpected Keychain errors.
    func retrievePINWithBiometric(context: LAContext) throws -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: KeychainKey.biometricPIN,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
            kSecUseAuthenticationContext as String: context,
        ]

        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)

        if status == errSecItemNotFound || status == errSecUserCanceled || status == errSecAuthFailed {
            return nil
        }

        guard status == errSecSuccess, let data = result as? Data else {
            throw KeychainError.retrieveFailed(status)
        }

        return String(data: data, encoding: .utf8)
    }

    /// Remove the biometric PIN. Called when biometric unlock is disabled.
    func deleteBiometricPIN() {
        delete(key: KeychainKey.biometricPIN)
    }

    // MARK: - PIN Lockout Persistence (H7)

    /// Persist the PIN failed attempt count in the Keychain.
    func setLockoutAttempts(_ count: Int) {
        let data = withUnsafeBytes(of: count) { Data($0) }
        setKeychainItem(account: KeychainKey.pinLockoutAttempts, data: data)
    }

    /// Read the PIN failed attempt count from the Keychain. Returns 0 if not set.
    func getLockoutAttempts() -> Int {
        guard let data = getKeychainItem(account: KeychainKey.pinLockoutAttempts),
              data.count == MemoryLayout<Int>.size else { return 0 }
        // `loadUnaligned`, here and in `getLockoutUntil`: a small `Data` keeps its
        // bytes inline with no alignment guarantee, and `load(as:)` traps on a
        // misaligned pointer. Thread Sanitizer's allocator exposed it —
        // `AuthLoginBDDTests` crashed with "load from misaligned raw pointer" on
        // every TSan run (#1920 audit).
        return data.withUnsafeBytes { $0.loadUnaligned(as: Int.self) }
    }

    /// Persist the lockout expiry timestamp in the Keychain.
    func setLockoutUntil(_ date: Date) {
        let interval = date.timeIntervalSince1970
        let data = withUnsafeBytes(of: interval) { Data($0) }
        setKeychainItem(account: KeychainKey.pinLockoutUntil, data: data)
    }

    /// Read the lockout expiry timestamp from the Keychain. Returns `.distantPast` if not set.
    func getLockoutUntil() -> Date {
        guard let data = getKeychainItem(account: KeychainKey.pinLockoutUntil),
              data.count == MemoryLayout<Double>.size else { return .distantPast }
        let interval = data.withUnsafeBytes { $0.loadUnaligned(as: Double.self) }
        return Date(timeIntervalSince1970: interval)
    }

    /// Clear all lockout state. Called on successful PIN entry.
    func clearLockoutState() {
        delete(key: KeychainKey.pinLockoutAttempts)
        delete(key: KeychainKey.pinLockoutUntil)
    }

    // MARK: - Low-Level Keychain Helpers

    /// Write raw data to a Keychain item, creating or updating as needed.
    /// Uses default accessibility (WhenUnlockedThisDeviceOnly).
    private func setKeychainItem(account: String, data: Data) {
        // Try update first, then add
        do {
            try store(key: account, data: data)
        } catch {
            // Silently fail for lockout persistence — non-critical
        }
    }

    /// Read raw data from a Keychain item. Returns nil if not found.
    private func getKeychainItem(account: String) -> Data? {
        return try? retrieve(key: account)
    }

    /// Store a UTF-8 string in the Keychain.
    func storeString(_ value: String, key: String, biometric: Bool = false) throws {
        guard let data = value.data(using: .utf8) else {
            throw KeychainError.encodingFailed
        }
        try store(key: key, data: data, biometric: biometric)
    }

    /// Retrieve a UTF-8 string from the Keychain.
    func retrieveString(key: String) throws -> String? {
        guard let data = try retrieve(key: key) else { return nil }
        guard let string = String(data: data, encoding: .utf8) else {
            throw KeychainError.decodingFailed
        }
        return string
    }
}

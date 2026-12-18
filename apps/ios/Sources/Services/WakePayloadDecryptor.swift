import Foundation
import Security

// This file is compiled into BOTH the app and the notification service extension
// (#747), so it depends on Foundation, Security and the UniFFI bindings only — never
// on the app's services, view models, `L10n` or anything that can reach the device
// identity keys. What the extension can do is exactly what is in here.

// MARK: - Wake key location

/// Where the wake private key lives, and the one place that says so.
///
/// The wake key is the only secret the notification service extension holds. It opens
/// the push-wake tier (`Shape.pushWake`) — routing metadata only (hub, type, ids) — and
/// nothing else: the Rust crate refuses every other shape under it. It is deliberately
/// NOT the device identity: the PIN-protected Ed25519/X25519 device keys stay in the
/// app's own keychain group, which the extension's entitlements do not list.
enum WakeKeychain {
    static let service = "org.llamenos.hotline.wake"
    static let account = "wake-private-key"

    /// The shared group's suffix. The full group is `<AppIdentifierPrefix><suffix>`.
    static let sharedGroupSuffix = "org.llamenos.hotline.wake"
    /// The app's own group (the application identifier): where every other keychain item,
    /// and — before the extension existed — the wake key, lives.
    static let appGroupSuffix = "org.llamenos.hotline"

    /// Info.plist key, in BOTH the app and the extension, carrying `$(AppIdentifierPrefix)`
    /// (the team prefix with its trailing dot). The access-group strings cannot be derived
    /// from the bundle identifier alone — the team prefix is a build-time value.
    static let groupPrefixInfoKey = "LlamenosKeychainGroupPrefix"

    /// Readable once the device has been unlocked after boot, and never copied off it.
    ///
    /// `WhenUnlocked…` (what the key used before) would make the extension unable to read
    /// the key for exactly the push it exists for: a notification arriving while the phone
    /// is locked. `AfterFirstUnlock…ThisDeviceOnly` is the weakest class that works, and
    /// the `ThisDeviceOnly` half keeps the key out of backups and iCloud Keychain. Before
    /// the first unlock after a reboot the read fails and the push is shown generically.
    static let accessibility = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly

    static func groupPrefix(bundle: Bundle = .main) -> String? {
        guard let prefix = bundle.object(forInfoDictionaryKey: groupPrefixInfoKey) as? String,
              !prefix.isEmpty, prefix.hasSuffix("."), !prefix.contains("$") else { return nil }
        return prefix
    }
}

// MARK: - WakeKeyStore

/// Why the wake key could not be read. The distinction exists for logs and tests; the
/// notification shown to the user is the same generic one for every case.
enum WakeKeyReadError: Error, Equatable {
    /// No wake key stored: the app has not generated one yet (or it was wiped).
    case missing
    /// The keychain refused because the device has not been unlocked since boot.
    case lockedBeforeFirstUnlock
    /// Any other keychain failure, by status code (never by value).
    case failed(OSStatus)
}

/// A write to the wake key's keychain location failed, by status code (never by value).
enum WakeKeyStoreError: Error, Equatable {
    case storageFailed(OSStatus)
}

/// The wake private key in the keychain, as lowercase hex UTF-8 (the format it has always
/// had — unchanged so a stored key survives the move to the shared group unrotated).
struct WakeKeyStore: Sendable {
    let service: String
    let account: String
    /// The group the key lives in. `nil` means "the caller's default group": unit tests,
    /// which run with a throwaway `service` and must not depend on entitlements.
    let accessGroup: String?
    /// The group the key was stored in before the shared group existed, for migration.
    /// `nil` when there is nothing to migrate from.
    let legacyAccessGroup: String?

    init(service: String = WakeKeychain.service,
         account: String = WakeKeychain.account,
         accessGroup: String?,
         legacyAccessGroup: String? = nil) {
        self.service = service
        self.account = account
        self.accessGroup = accessGroup
        self.legacyAccessGroup = legacyAccessGroup
    }

    /// The store the app and the extension both use: the shared group named by this
    /// bundle's Info.plist. `nil` when the bundle carries no (or an unexpanded) prefix —
    /// callers treat that as "no wake key available", never as "use some other group".
    static func shared(bundle: Bundle = .main) -> WakeKeyStore? {
        guard let prefix = WakeKeychain.groupPrefix(bundle: bundle) else { return nil }
        return WakeKeyStore(
            accessGroup: prefix + WakeKeychain.sharedGroupSuffix,
            legacyAccessGroup: prefix + WakeKeychain.appGroupSuffix
        )
    }

    private func baseQuery(group: String?) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if let group { query[kSecAttrAccessGroup as String] = group }
        return query
    }

    /// Read the key from `group`, matching any synchronizable state so a legacy item that
    /// was ever synced is still found (and then migrated off sync).
    private func read(group: String?) throws -> Data {
        var query = baseQuery(group: group)
        query[kSecAttrSynchronizable as String] = kSecAttrSynchronizableAny
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        switch status {
        case errSecSuccess:
            guard let data = result as? Data else { throw WakeKeyReadError.failed(errSecDecode) }
            return data
        case errSecItemNotFound:
            throw WakeKeyReadError.missing
        case errSecInteractionNotAllowed:
            throw WakeKeyReadError.lockedBeforeFirstUnlock
        default:
            throw WakeKeyReadError.failed(status)
        }
    }

    /// The wake private key (hex, UTF-8 bytes). The caller owns the returned `Data` and
    /// should `zeroize()` it when done.
    func readKey() throws -> Data {
        try read(group: accessGroup)
    }

    /// Store (or replace) the key, device-only, non-syncable, readable after first unlock.
    func writeKey(_ keyHex: String) throws {
        guard var data = keyHex.data(using: .utf8) else { throw WakeKeyStoreError.storageFailed(errSecParam) }
        defer { data.zeroize() }

        // Replace, including any item that was ever synced (kSecAttrSynchronizableAny).
        var deleteQuery = baseQuery(group: accessGroup)
        deleteQuery[kSecAttrSynchronizable as String] = kSecAttrSynchronizableAny
        SecItemDelete(deleteQuery as CFDictionary)

        var addQuery = baseQuery(group: accessGroup)
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = WakeKeychain.accessibility
        addQuery[kSecAttrSynchronizable as String] = kCFBooleanFalse!
        let status = SecItemAdd(addQuery as CFDictionary, nil)
        guard status == errSecSuccess else { throw WakeKeyStoreError.storageFailed(status) }
    }

    /// Move a key stored before the extension existed into the shared group — the SAME
    /// bytes, so the public key already registered with the server stays valid (no
    /// rotation) — and then remove the old copy so the key lives in one place only.
    ///
    /// Returns whether anything was moved. Idempotent. If the shared item exists it wins
    /// and a stale legacy item is only removed. A failure leaves the legacy item in place
    /// (it is deleted only after the new item is written and read back), so a migration
    /// that is interrupted or refused never loses the key.
    @discardableResult
    func migrateLegacyKeyIfNeeded() throws -> Bool {
        guard let legacyGroup = legacyAccessGroup, legacyGroup != accessGroup else { return false }

        var legacy: Data
        do {
            legacy = try read(group: legacyGroup)
        } catch WakeKeyReadError.missing {
            return false
        } catch WakeKeyReadError.lockedBeforeFirstUnlock {
            // Cannot read it now; the next unlocked launch migrates. Not an error.
            return false
        }
        defer { legacy.zeroize() }

        var existing: Data?
        do { existing = try read(group: accessGroup) } catch WakeKeyReadError.missing { existing = nil }
        defer { existing?.zeroize() }

        if existing == nil {
            guard let keyHex = String(data: legacy, encoding: .utf8) else {
                throw WakeKeyStoreError.storageFailed(errSecDecode)
            }
            try writeKey(keyHex)
            var written = try readKey()
            defer { written.zeroize() }
            guard written.isEqualInConstantTime(to: legacy) else { throw WakeKeyStoreError.storageFailed(errSecDecode) }
        }

        var deleteQuery = baseQuery(group: legacyGroup)
        deleteQuery[kSecAttrSynchronizable as String] = kSecAttrSynchronizableAny
        SecItemDelete(deleteQuery as CFDictionary)
        return true
    }

    /// Remove the key, in the shared group and in the legacy one, synced or not.
    func deleteKey() {
        for group in [accessGroup, legacyAccessGroup] {
            var query = baseQuery(group: group)
            query[kSecAttrSynchronizable as String] = kSecAttrSynchronizableAny
            SecItemDelete(query as CFDictionary)
        }
    }
}

extension Data {
    /// Compare two secret byte strings without an early exit: every byte of the longer
    /// operand is examined and the result depends only on the accumulated difference, so
    /// the time taken does not reveal where (or whether early) the operands diverge. A
    /// length mismatch is folded into the same accumulator rather than short-circuiting.
    func isEqualInConstantTime(to other: Data) -> Bool {
        let lhs = [UInt8](self)
        let rhs = [UInt8](other)
        var difference = UInt32(truncatingIfNeeded: lhs.count ^ rhs.count)
        for index in 0..<Swift.max(lhs.count, rhs.count) {
            let a: UInt8 = index < lhs.count ? lhs[index] : 0
            let b: UInt8 = index < rhs.count ? rhs[index] : 0
            difference |= UInt32(a ^ b)
        }
        return difference == 0
    }

    /// Overwrite the bytes in place. Best effort — Swift gives no stronger guarantee for
    /// a copied buffer — but it clears the buffer this code controls.
    mutating func zeroize() {
        guard !isEmpty else { return }
        resetBytes(in: startIndex..<endIndex)
    }
}

// MARK: - Wake payload

/// What the push-wake tier carries: routing metadata only. `previewText` and every other
/// full-tier field live in `encryptedFull`, which only the unlocked app opens — and are
/// absent here by construction (this type has nowhere to put them).
struct WakePayload: Equatable, Sendable {
    let hubId: String?
    let type: String
    let conversationId: String?
    let channelType: String?
    let shiftId: String?
    let startsAt: String?
    /// The call reference of an incoming-call wake (the opaque push reference).
    let callId: String?
    /// An explicit deep-link target, when the sender names one.
    let entityId: String?

    /// Parse the decrypted wake JSON. Only a JSON object with a non-empty string `type`
    /// is a wake payload; anything else is malformed. Unknown fields are ignored.
    init(json data: Data) throws {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = object["type"] as? String, !type.isEmpty else {
            throw WakePayloadError.malformedPayload
        }
        func string(_ key: String) -> String? {
            guard let value = object[key] as? String, !value.isEmpty else { return nil }
            return value
        }
        self.type = type
        hubId = string("hubId")
        conversationId = string("conversationId")
        channelType = string("channelType")
        shiftId = string("shiftId")
        startsAt = string("startsAt")
        callId = string("callId")
        entityId = string("entityId")
    }
}

/// Why a wake payload could not be turned into a `WakePayload`. Every case is shown to the
/// user as the same generic notification.
enum WakePayloadError: Error, Equatable {
    /// There is no wake key to open it with (not generated, wiped, or the keychain read failed).
    case keyUnavailable(WakeKeyReadError)
    /// The `encrypted` value is not an `{enc, ct}` envelope.
    case malformedEnvelope
    /// The envelope did not open: wrong key, tampered, or sealed as another shape.
    case decryptionFailed
    /// It opened, but the plaintext is not a wake payload.
    case malformedPayload

    /// A short, value-free label for logs.
    var logLabel: String {
        switch self {
        case .keyUnavailable(.missing): return "no-wake-key"
        case .keyUnavailable(.lockedBeforeFirstUnlock): return "before-first-unlock"
        case .keyUnavailable(.failed(let status)): return "keychain-\(status)"
        case .malformedEnvelope: return "malformed-envelope"
        case .decryptionFailed: return "decryption-failed"
        case .malformedPayload: return "malformed-payload"
        }
    }
}

// MARK: - WakePayloadDecryptor

/// Opens the push-wake tier with the wake key. The one decryption path for the app's
/// foreground handler and the notification service extension.
///
/// The wake key is loaded into the crate's process state for the duration of one open and
/// cleared afterwards, so a process that opens one push does not keep the key resident
/// (the extension process is short-lived but not guaranteed to be killed).
struct WakePayloadDecryptor {
    /// Reads the wake key (hex, UTF-8). The caller zeroizes what it returns.
    typealias KeyReader = () throws -> Data
    /// Loads the key into the crate, opens `envelope` as `Shape.pushWake`, clears the key,
    /// and returns the plaintext bytes.
    typealias Opener = (_ keyHex: String, _ envelope: HpkeEnvelope) throws -> Data

    private let readKey: KeyReader
    private let open: Opener

    init(readKey: @escaping KeyReader, open: @escaping Opener = WakePayloadDecryptor.openWithCrate) {
        self.readKey = readKey
        self.open = open
    }

    /// The decryptor for this bundle's shared wake key. With no usable group in the bundle
    /// every decryption fails as "key unavailable" rather than reading from anywhere else.
    static func standard(bundle: Bundle = .main) -> WakePayloadDecryptor {
        guard let store = WakeKeyStore.shared(bundle: bundle) else {
            return WakePayloadDecryptor(readKey: { throw WakeKeyReadError.missing })
        }
        return WakePayloadDecryptor(readKey: store.readKey)
    }

    static func openWithCrate(keyHex: String, envelope: HpkeEnvelope) throws -> Data {
        try mobileLoadWakeKey(secretHex: keyHex)
        defer { mobileClearWakeKey() }
        let plaintextHex = try mobileShapeOpenWithWakeKey(shape: .pushWake, envelope: envelope)
        guard let plaintext = Self.data(fromHex: plaintextHex) else { throw WakePayloadError.decryptionFailed }
        return plaintext
    }

    /// Open `encrypted` (the push's JSON envelope string) and return the plaintext bytes.
    func decryptPlaintext(encrypted: String) throws -> Data {
        guard let envelope = Self.envelope(from: encrypted) else { throw WakePayloadError.malformedEnvelope }

        var keyData: Data
        do {
            keyData = try readKey()
        } catch let error as WakeKeyReadError {
            throw WakePayloadError.keyUnavailable(error)
        } catch {
            throw WakePayloadError.keyUnavailable(.failed(errSecInternalError))
        }
        defer { keyData.zeroize() }
        guard let keyHex = String(data: keyData, encoding: .utf8) else {
            throw WakePayloadError.keyUnavailable(.failed(errSecDecode))
        }

        do {
            return try open(keyHex, envelope)
        } catch {
            throw WakePayloadError.decryptionFailed
        }
    }

    /// Open and parse a wake payload.
    func decrypt(encrypted: String) throws -> WakePayload {
        var plaintext = try decryptPlaintext(encrypted: encrypted)
        defer { plaintext.zeroize() }
        return try WakePayload(json: plaintext)
    }

    // MARK: Helpers

    static func envelope(from encrypted: String) -> HpkeEnvelope? {
        let trimmed = encrypted.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let data = trimmed.data(using: .utf8),
              let envelope = try? JSONDecoder().decode(HpkeEnvelope.self, from: data),
              !envelope.enc.isEmpty, !envelope.ct.isEmpty else { return nil }
        return envelope
    }

    static func data(fromHex hex: String) -> Data? {
        guard hex.count % 2 == 0 else { return nil }
        var data = Data(capacity: hex.count / 2)
        var index = hex.startIndex
        while index < hex.endIndex {
            let next = hex.index(index, offsetBy: 2)
            guard let byte = UInt8(hex[index..<next], radix: 16) else { return nil }
            data.append(byte)
            index = next
        }
        return data
    }
}

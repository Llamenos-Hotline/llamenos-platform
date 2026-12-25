import Foundation

// MARK: - AuthError

enum AuthError: LocalizedError {
    case noStoredKeys
    case pinMismatch
    case credentialTooShort
    case pinTooShort
    case pinTooLong
    case pinNotNumeric
    case biometricNotAvailable
    case hubURLRequired
    case identityAlreadyExists
    case wipeOutstanding

    var errorDescription: String? {
        switch self {
        case .noStoredKeys:
            return NSLocalizedString("error_no_stored_keys", comment: "No stored keys found")
        case .pinMismatch:
            return NSLocalizedString("error_pin_mismatch", comment: "Credentials do not match")
        case .credentialTooShort:
            return NSLocalizedString("error_credential_too_short", comment: "PIN or passphrase must be at least 8 characters")
        case .pinTooShort:
            return NSLocalizedString("error_pin_too_short", comment: "PIN or passphrase must be at least 8 characters")
        case .pinTooLong:
            return NSLocalizedString("error_pin_too_long", comment: "PIN must be at most 8 digits")
        case .pinNotNumeric:
            return NSLocalizedString("error_pin_not_numeric", comment: "PIN must contain only digits")
        case .biometricNotAvailable:
            return NSLocalizedString("error_biometric_not_available", comment: "Biometric authentication is not available")
        case .hubURLRequired:
            return NSLocalizedString("error_hub_url_required", comment: "Hub URL is required")
        case .identityAlreadyExists:
            return NSLocalizedString("error_identity_exists", comment: "An identity already exists")
        case .wipeOutstanding:
            return NSLocalizedString(
                "one_tap_wipe_incomplete",
                comment: "The wipe did not finish; the PIN-protected keys remain. Says to unlock the device and try again, else contact an admin."
            )
        }
    }
}

// MARK: - AuthService

/// Coordinates CryptoService and KeychainService to implement the full auth lifecycle:
/// device key generation, PIN-based encryption/storage, PIN unlock, and biometric
/// unlock. This is the single point of truth for auth state transitions.
///
/// ## V3 Device Key Model
/// Device keys (Ed25519 signing + X25519 encryption) are generated once per device.
/// The PIN encrypts the device key blob which is stored in the Keychain.
/// Secrets are held exclusively in Rust memory and never exposed to Swift.
///
/// `@MainActor` (#1920 audit): every mutator is synchronous and every caller —
/// `AppState`, `AuthViewModel`, `PINViewModel`, the preferences view — already runs on
/// main, so its state was main-confined by convention only. Isolation lets the compiler
/// hold that line.
@MainActor
@Observable
final class AuthService {
    let cryptoService: CryptoService
    let keychainService: KeychainService

    /// Whether encrypted device keys exist in the Keychain (user has completed onboarding).
    private(set) var hasStoredKeys: Bool = false

    /// Whether biometric unlock is enabled for this identity.
    private(set) var isBiometricEnabled: Bool = false

    /// The hub URL, if configured.
    private(set) var hubURL: String?

    /// Finishes a panic or remote wipe still owed when an unlock or a new identity meets it, and
    /// answers whether its Keychain delete took. The app sets it to ``WipeService/wipeAll()``,
    /// the complete path a panic or remote wipe runs (every key service, the wake key's
    /// included, and every on-disk step): the run that owed it may have ended part-way, and a
    /// launch while the device was locked could not judge it (#4075). A service built on its
    /// own runs the Keychain step, ``KeychainService/deleteAllForWipe()``.
    @ObservationIgnored var finishOwedWipe: @MainActor () -> Bool

    init(cryptoService: CryptoService, keychainService: KeychainService) {
        self.cryptoService = cryptoService
        self.keychainService = keychainService
        finishOwedWipe = { [keychainService] in keychainService.deleteAllForWipe() }
        loadPersistedState()
    }

    // MARK: - State Loading

    /// Load persisted auth state from Keychain on startup, and again after a wipe has run.
    func loadPersistedState() {
        do {
            hasStoredKeys = try keychainService.retrieve(key: KeychainKey.encryptedKeys) != nil
            hubURL = try keychainService.retrieveString(key: KeychainKey.hubURL)
            if let biometricData = try keychainService.retrieve(key: KeychainKey.biometricEnabled) {
                isBiometricEnabled = biometricData.first == 1
            }
        } catch {
            // Keychain read failures on first launch are expected (no items yet).
            hasStoredKeys = false
            hubURL = nil
            isBiometricEnabled = false
        }
    }

    // MARK: - Hub URL

    /// Persist the hub URL for API connections.
    func setHubURL(_ url: String) throws {
        let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw AuthError.hubURLRequired }
        try keychainService.storeString(trimmed, key: KeychainKey.hubURL)
        hubURL = trimmed
    }

    // MARK: - Onboarding (New Device Identity)

    /// Generate new device keys and persist them, protected by the user's PIN.
    /// In the v3 model, key generation and PIN encryption happen atomically —
    /// there is no separate "show device key" step. Device keys are non-exportable;
    /// multi-device support uses device linking via sigchain + PUK.
    ///
    /// Returns the DeviceKeyState (public keys) for display/registration.
    func createNewIdentity(pin: String, enableBiometric: Bool = false) throws -> DeviceKeyState {
        try validatePIN(pin)
        try finishOwedWipeBeforeNewKeys()

        let deviceId = UUID().uuidString
        let encrypted = try cryptoService.generateDeviceKeys(deviceId: deviceId, pin: pin)

        // A new device identity: the sigchain head recorded for a previous one
        // is not its, and storeDeviceKeys clears it (#2496).
        try storeDeviceKeys(encrypted)

        // Store biometric preference
        let biometricByte: Data = enableBiometric ? Data([1]) : Data([0])
        try keychainService.store(key: KeychainKey.biometricEnabled, data: biometricByte)

        if enableBiometric {
            try keychainService.storePINForBiometric(pin)
        }

        hasStoredKeys = true
        isBiometricEnabled = enableBiometric

        return encrypted.state
    }

    // MARK: - Restore (device backup, v6)

    /// Restore this device's identity from a backup file under a new `pin`. Rust
    /// opens the backup and loads the recovered seeds (the X-Wing one included,
    /// #3053); only the re-encrypted blob comes back, and it is stored through
    /// `storeDeviceKeys`, so a sigchain head a different identity left on this
    /// device is cleared rather than failing the restored one's identity check
    /// closed (#3051). A head for the same identity is kept. Biometric unlock is
    /// left off: it is re-enabled against the new PIN.
    ///
    /// Returns the restored DeviceKeyState (public keys).
    func restoreIdentity(
        backupJson: String, credential: String, isRecoveryKey: Bool, pin: String
    ) throws -> DeviceKeyState {
        try validatePIN(pin)
        try finishOwedWipeBeforeNewKeys()
        let encrypted = try cryptoService.restoreBackup(
            backupJson: backupJson, credential: credential, isRecoveryKey: isRecoveryKey,
            newPin: pin, deviceId: UUID().uuidString
        )
        try storeDeviceKeys(encrypted)
        try keychainService.store(key: KeychainKey.biometricEnabled, data: Data([0]))
        keychainService.deleteBiometricPIN()
        hasStoredKeys = true
        isBiometricEnabled = false
        return encrypted.state
    }

    /// Persist `encrypted` as this device's keys — the one write every identity
    /// source goes through: a newly generated identity and a restored backup alike.
    ///
    /// The sigchain head recorded for ANOTHER identity is deleted: it is not this
    /// identity's, and left in place it fails `DeviceIdentityService.ensureIdentity`
    /// closed for good (#3051). A head for the SAME identity — a restore of it — is
    /// kept, so its rollback guard survives the restore. A head that cannot be read
    /// is treated as another identity's.
    private func storeDeviceKeys(_ encrypted: EncryptedDeviceKeys) throws {
        let headUser = (try? keychainService.retrieveString(key: KeychainKey.sigchainHead))?
            .split(separator: ":").first.map(String.init)
        if headUser != encrypted.state.signingPubkeyHex {
            keychainService.delete(key: KeychainKey.sigchainHead)
            keychainService.delete(key: KeychainKey.ownUserChain)
        }
        try keychainService.store(key: KeychainKey.encryptedKeys, data: try JSONEncoder().encode(encrypted))
        // Device ID for the sigchain.
        try keychainService.storeString(encrypted.state.deviceId, key: KeychainKey.deviceID)
    }

    /// A wipe still owed is finished before new keys are made (#4065): they must never sit
    /// beside items it was meant to destroy (the biometric PIN among them), nor hide what it
    /// was for. It runs before the keys are generated or restored, because the wipe's last
    /// step locks the crypto session they would be loaded into. One that may be owed (its
    /// record, or the stored keys, cannot be read) refuses too, and deletes nothing.
    private func finishOwedWipeBeforeNewKeys() throws {
        switch keychainService.owedWipe() {
        case .notOwed:
            return
        case .owed:
            guard finishOwedWipe() else { throw AuthError.wipeOutstanding }
        case .undetermined:
            throw AuthError.wipeOutstanding
        }
    }

    // MARK: - PIN Unlock

    /// Unlock the stored device identity using the user's PIN.
    /// Decrypts device keys from Keychain and loads them into Rust crypto state.
    func unlockWithPIN(_ pin: String) throws {
        // Keys a panic or remote wipe was meant to destroy are never unlocked (#4065).
        if let done = finishOutstandingWipe() {
            throw done ? AuthError.noStoredKeys : AuthError.wipeOutstanding
        }
        guard let jsonData = try keychainService.retrieve(key: KeychainKey.encryptedKeys) else {
            throw AuthError.noStoredKeys
        }

        let encrypted = try JSONDecoder().decode(EncryptedDeviceKeys.self, from: jsonData)
        _ = try cryptoService.unlockWithPin(data: encrypted, pin: pin)
    }

    /// Finishes a panic or remote wipe that has not taken yet (#4065), through
    /// ``finishOwedWipe``. Answers nil when none is owed for the identity stored now; otherwise
    /// whether the keys are gone now. While it answers false, nothing may unlock. A wipe that
    /// may be owed (its record, or the stored keys, cannot be read, #4075) answers false and
    /// deletes nothing.
    func finishOutstandingWipe() -> Bool? {
        switch keychainService.owedWipe() {
        case .notOwed:
            return nil
        case .undetermined:
            return false
        case .owed:
            let done = finishOwedWipe()
            loadPersistedState()
            return done
        }
    }

    // MARK: - Biometric Unlock

    /// Enable or disable biometric unlock. When enabling, requires the current PIN
    /// to store it behind biometric-protected Keychain item (C5). When disabling,
    /// removes the biometric PIN.
    func setBiometricEnabled(_ enabled: Bool, pin: String? = nil) throws {
        let biometricByte: Data = enabled ? Data([1]) : Data([0])
        try keychainService.store(key: KeychainKey.biometricEnabled, data: biometricByte)
        isBiometricEnabled = enabled

        if enabled, let pin {
            try keychainService.storePINForBiometric(pin)
        } else if !enabled {
            keychainService.deleteBiometricPIN()
        }
    }

    // MARK: - Lock

    /// Lock the app by zeroizing device secrets in Rust memory.
    /// Public keys remain for display ("Locked as ...").
    /// Answers whether the device keys were cleared (``CryptoService/lock()``).
    @discardableResult
    func lock() -> Bool {
        cryptoService.lock()
    }

    // MARK: - Logout / Reset

    /// Completely remove all stored identity data. This is destructive — the user
    /// must create a new identity afterwards (device linking is not offered, #1028).
    ///
    /// Answers whether the identity's items are gone from the Keychain. When a delete did not
    /// take, even on its retry, the PIN-encrypted keys may still be on the device: the caller
    /// must tell the user so and never report the logout or wipe as done (#4065).
    @discardableResult
    func logout() -> Bool {
        let keysGone = keychainService.delete(key: KeychainKey.encryptedKeys)
        // Every delete runs, whatever an earlier one answered.
        let restGone = [
            keychainService.delete(key: KeychainKey.hubURL),
            keychainService.delete(key: KeychainKey.biometricEnabled),
            keychainService.delete(key: KeychainKey.deviceID),
            keychainService.delete(key: KeychainKey.acceptedSigningPubkey),
            keychainService.delete(key: KeychainKey.biometricPIN),
        ].allSatisfy { $0 }
        // The attempt counter must never reset while the keys it protects are still on the
        // device: the PIN-lockout wipe ends here.
        if keysGone { keychainService.clearLockoutState() }
        // The hub chains this device verified name every member of each hub and
        // their roles: a signed-out device — and the PIN-lockout wipe, which ends
        // here — must not keep them.
        let chainsGone = keychainService.deleteHubChainRecords()
        hasStoredKeys = !keysGone
        isBiometricEnabled = false
        hubURL = nil
        // Last: a lock that cannot clear the keys from memory ends the process (#4065), and
        // nothing above may be left on the device when it does.
        cryptoService.lock()
        return keysGone && restGone && chainsGone
    }

    // MARK: - Credential Validation

    /// Validate credential format: numeric PIN (8+ digits) or alphanumeric passphrase (8+ chars with at least one letter).
    func validatePIN(_ credential: String) throws {
        guard credential.count >= 8 else { throw AuthError.credentialTooShort }
        // All digits = numeric PIN (valid)
        if credential.allSatisfy(\.isNumber) { return }
        // Alphanumeric passphrase: must contain at least one letter
        guard credential.contains(where: \.isLetter) else { throw AuthError.credentialTooShort }
    }

    /// Validate that two PINs match (for set/confirm flow).
    func validatePINConfirmation(_ pin: String, confirmation: String) throws {
        try validatePIN(pin)
        guard pin == confirmation else { throw AuthError.pinMismatch }
    }
}

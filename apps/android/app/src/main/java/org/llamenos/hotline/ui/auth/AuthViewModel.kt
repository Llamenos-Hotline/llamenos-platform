package org.llamenos.hotline.ui.auth

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.InviteHubMismatchException
import org.llamenos.hotline.api.InviteRepository
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.crypto.BiometricKeyInvalidatedException
import org.llamenos.hotline.crypto.BiometricKeyStore
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.DeviceKeyState
import org.llamenos.hotline.crypto.EncryptedDeviceKeys
import org.llamenos.hotline.crypto.KeyValueStore
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.crypto.NativeCryptoLibraryMissingException
import org.llamenos.hotline.crypto.PinLockoutState
import org.llamenos.hotline.logging.AppLog
import org.llamenos.hotline.model.InviteCodeParser
import org.llamenos.hotline.service.DeviceRegistrationManager
import org.llamenos.hotline.service.OfflineQueue
import org.llamenos.hotline.telephony.SipRegistrar
import org.llamenos.hotline.service.PushRegistrationManager
import java.io.IOException
import javax.inject.Inject

/**
 * Serializable representation of EncryptedDeviceKeys for storage in KeystoreService.
 */
@Serializable
data class StoredKeyData(
    val kdfVersion: UByte = 2u,
    val salt: String,
    val argon2MCost: UInt = 65_536u,
    val argon2TCost: UInt = 3u,
    val argon2PCost: UInt = 4u,
    val nonce: String,
    val ciphertext: String,
    val signingPubkeyHex: String,
    val encryptionPubkeyHex: String,
    val deviceId: String,
    /** X-Wing public key, fixed for the device's life (#2496). */
    val kemPubkeyHex: String,
) {
    fun toEncrypted() = EncryptedDeviceKeys(
        kdfVersion = kdfVersion,
        salt = salt,
        argon2MCost = argon2MCost,
        argon2TCost = argon2TCost,
        argon2PCost = argon2PCost,
        nonce = nonce,
        ciphertext = ciphertext,
        state = DeviceKeyState(
            deviceId = deviceId,
            signingPubkeyHex = signingPubkeyHex,
            encryptionPubkeyHex = encryptionPubkeyHex,
            kemPubkeyHex = kemPubkeyHex,
        ),
    )

    companion object {
        fun of(encrypted: EncryptedDeviceKeys) = StoredKeyData(
            kdfVersion = encrypted.kdfVersion,
            salt = encrypted.salt,
            argon2MCost = encrypted.argon2MCost,
            argon2TCost = encrypted.argon2TCost,
            argon2PCost = encrypted.argon2PCost,
            nonce = encrypted.nonce,
            ciphertext = encrypted.ciphertext,
            signingPubkeyHex = encrypted.state.signingPubkeyHex,
            encryptionPubkeyHex = encrypted.state.encryptionPubkeyHex,
            deviceId = encrypted.state.deviceId,
            kemPubkeyHex = encrypted.state.kemPubkeyHex,
        )
    }
}

/**
 * Persist [encrypted] as this device's keys — the one write every identity source
 * goes through: a newly generated identity and a restored backup alike.
 *
 * The sigchain head recorded for ANOTHER identity is cleared: it is not this
 * identity's, and left in place it fails [DeviceRegistrationManager.ensureIdentity]
 * closed for good (#3051). A head for the SAME identity — a restore of it — is
 * kept, so its rollback guard survives the restore.
 */
internal fun KeyValueStore.storeDeviceKeys(encrypted: EncryptedDeviceKeys, json: Json = Json) {
    val head = retrieve(KeystoreService.KEY_SIGCHAIN_HEAD)
    if (head != null && head.substringBefore(':') != encrypted.state.signingPubkeyHex) {
        delete(KeystoreService.KEY_SIGCHAIN_HEAD)
        // The own user chain held beside it is that identity's too (#3729).
        delete(org.llamenos.hotline.hub.OwnUserChain.KEY_OWN_USER_CHAIN)
    }
    store(KeystoreService.KEY_ENCRYPTED_KEYS, json.encodeToString(StoredKeyData.of(encrypted)))
    // Pubkeys for display when locked.
    store(KeystoreService.KEY_SIGNING_PUBKEY, encrypted.state.signingPubkeyHex)
    store(KeystoreService.KEY_ENCRYPTION_PUBKEY, encrypted.state.encryptionPubkeyHex)
    store(KeystoreService.KEY_DEVICE_ID, encrypted.state.deviceId)
}

data class AuthUiState(
    val isLoading: Boolean = false,
    val error: String? = null,

    // Login screen
    val hubUrl: String = "",
    val inviteCode: String = "",

    // Invite-code enrollment (#1345)
    val enrollment: EnrollmentState = EnrollmentState.NotApplicable,

    // PIN
    val pin: String = "",
    val confirmPin: String = "",
    val isConfirmingPin: Boolean = false,
    val pinMismatch: Boolean = false,

    // PIN lockout
    val isLockedOut: Boolean = false,
    val lockoutUntil: Long = 0L,
    val isWiped: Boolean = false,
    /** With [isWiped]: the lockout's wipe did not reach the disk, so the keys are still stored (#4065). */
    val wipeIncomplete: Boolean = false,
    val failedAttempts: Int = 0,

    // Auth state
    val hasStoredKeys: Boolean = false,
    val isAuthenticated: Boolean = false,
)

/** Classified redemption failure, mapped to a localized message by the UI. */
enum class EnrollmentError {
    INVALID_CODE,
    /** The invite link's anchor names another hub than its code (#3975). */
    HUB_MISMATCH,
    NOT_FOUND,
    EXPIRED,
    RATE_LIMITED,
    NETWORK,
    UNKNOWN,
}

/**
 * Invite-code enrollment progress (#1345).
 *
 * [NotApplicable] when no invite code was entered — the identity is created
 * locally and used as before. [Redeemed]/[Skipped] both end authenticated.
 */
sealed interface EnrollmentState {
    data object NotApplicable : EnrollmentState
    data object Redeeming : EnrollmentState
    data object Redeemed : EnrollmentState
    data class Failed(val error: EnrollmentError) : EnrollmentState
    data object Skipped : EnrollmentState
}

/**
 * Auth state after the user locks the app: PIN entry cleared and the
 * authenticated flag reset, so the PIN unlock screen does not treat the
 * just-locked session as already authenticated.
 */
internal fun AuthUiState.resetForLock(): AuthUiState = copy(
    pin = "",
    confirmPin = "",
    isConfirmingPin = false,
    pinMismatch = false,
    error = null,
    isAuthenticated = false,
)

/**
 * ViewModel for the authentication flow.
 *
 * Manages state for login and PIN setup/unlock.
 * All crypto operations are delegated to [CryptoService] and key persistence
 * to [KeystoreService].
 *
 * Auth flow (v3 device key model):
 * 1. Check for stored keys -> PINUnlock if found, Login if not
 * 2. Login: Enter hub URL → PINSet (device keys generated atomically with PIN encryption)
 * 3. PINUnlock: Enter PIN to decrypt stored device keys
 * 4. -> Dashboard
 *
 * Multi-device support is via device linking (QR scan), not key import.
 */
@HiltViewModel
class AuthViewModel @Inject constructor(
    private val cryptoService: CryptoService,
    private val keystoreService: KeyValueStore,
    private val biometricKeyStore: BiometricKeyStore,
    private val inviteRepository: InviteRepository,
    private val deviceRegistrationManager: DeviceRegistrationManager,
    private val pushRegistrationManager: PushRegistrationManager,
    private val webSocketService: WebSocketService,
    private val offlineQueue: OfflineQueue,
    private val sipRegistrar: SipRegistrar,
) : ViewModel() {

    private val json = Json { ignoreUnknownKeys = true }

    private val _uiState = MutableStateFlow(AuthUiState())
    val uiState: StateFlow<AuthUiState> = _uiState.asStateFlow()

    init {
        checkStoredKeys()
    }

    /**
     * Check if encrypted keys exist in secure storage.
     * Determines initial navigation destination (PINUnlock vs Login).
     */
    private fun checkStoredKeys() {
        val hasKeys = keystoreService.contains(KeystoreService.KEY_ENCRYPTED_KEYS)
        _uiState.update { it.copy(hasStoredKeys = hasKeys) }
    }

    /**
     * Update the hub URL field.
     */
    fun updateHubUrl(url: String) {
        _uiState.update { it.copy(hubUrl = url, error = null) }
    }

    /**
     * Update the invite code field. Accepts a bare code or a full invite link;
     * normalized at redemption time via [InviteCodeParser].
     */
    fun updateInviteCode(code: String) {
        _uiState.update { it.copy(inviteCode = code, error = null) }
    }

    /**
     * Validate and save hub URL, then navigate to PIN set.
     * Device keys are generated atomically with PIN encryption in [onPinSetComplete].
     */
    fun createNewIdentity() {
        _uiState.update { it.copy(isLoading = true, error = null) }

        val hubUrl = _uiState.value.hubUrl.trim()
        if (hubUrl.isNotEmpty()) {
            keystoreService.store(KeystoreService.KEY_HUB_URL, hubUrl)
        }

        // Navigate to PIN set — keys will be generated when PIN is confirmed
        _uiState.update { it.copy(isLoading = false) }
    }

    /**
     * Decide what happens right after local device keys are generated:
     * redeem the invite code if one was entered, else authenticate directly.
     */
    private fun onIdentityCreated() {
        val code = _uiState.value.inviteCode
        if (InviteCodeParser.extract(code) == null) {
            _uiState.update { it.copy(isAuthenticated = true) }
            onAuthenticated()
            return
        }
        redeemInvite(code)
    }

    /**
     * Redeem the entered invite code against the server, registering this
     * identity as a hub member. Called automatically after identity creation
     * when an invite code is present; [retryEnrollment] re-enters here after a
     * failure. Only resolves [AuthUiState.isAuthenticated] on success or when
     * the user skips ([skipEnrollment]).
     */
    fun redeemInvite(code: String) {
        _uiState.update { it.copy(enrollment = EnrollmentState.Redeeming) }
        viewModelScope.launch {
            // Validated first, like the invite screen's flow: the link's anchor is pinned
            // only for the hub the validation names (#3975).
            inviteRepository.validateAndRedeem(code)
                .onSuccess {
                    _uiState.update {
                        it.copy(
                            enrollment = EnrollmentState.Redeemed,
                            isAuthenticated = true,
                        )
                    }
                    onIdentityKnownToServer()
                    onAuthenticated()
                }
                .onFailure { e ->
                    _uiState.update {
                        it.copy(enrollment = EnrollmentState.Failed(classifyRedeemFailure(e)))
                    }
                }
        }
    }

    /** Retry a failed redemption with the same invite code. */
    fun retryEnrollment() {
        val code = _uiState.value.inviteCode
        if (InviteCodeParser.extract(code) != null) redeemInvite(code)
    }

    /**
     * Give up on enrolling for now and enter the app with the local identity.
     * The server still doesn't know this pubkey, so signed requests will 401
     * until an enrollment succeeds — surfaced by the existing auth-error flow.
     */
    fun skipEnrollment() {
        _uiState.update {
            it.copy(enrollment = EnrollmentState.Skipped, isAuthenticated = true)
        }
        onAuthenticated()
    }

    /**
     * Every path that resolves `isAuthenticated = true` funnels here.
     * UnifiedPush registration is per-device and hub-neutral (multi-hub
     * axiom): one registration serves every member hub, so it is kicked off
     * at authentication time rather than at hub selection.
     */
    private fun onAuthenticated() {
        pushRegistrationManager.ensureRegistered()
    }

    /**
     * The server knows this identity: register the device keys it seals to,
     * independent of push (#2119). Only called where that is true — after a
     * redemption succeeded or the stored keys unlocked. The PIN-set path cannot
     * call it: the invite is redeemed *after* PIN set (see [InviteViewModel]),
     * and an unknown pubkey is refused.
     */
    private fun onIdentityKnownToServer() {
        // Also verifies this device's sigchain identity — after genesis and the
        // first PUK if the user has no chain yet (spec 2026-11-25 §5, #2496).
        deviceRegistrationManager.ensureRegistered()
    }

    private fun classifyRedeemFailure(e: Throwable): EnrollmentError = when (e) {
        is InviteHubMismatchException -> EnrollmentError.HUB_MISMATCH
        is ApiException -> when (e.code) {
            400 -> EnrollmentError.INVALID_CODE
            404 -> EnrollmentError.NOT_FOUND
            410 -> EnrollmentError.EXPIRED
            429 -> EnrollmentError.RATE_LIMITED
            else -> EnrollmentError.UNKNOWN
        }
        is IOException -> EnrollmentError.NETWORK
        else -> EnrollmentError.UNKNOWN
    }

    /**
     * Update the PIN entry during PIN set or PIN unlock.
     */
    fun updatePin(newPin: String) {
        _uiState.update { it.copy(pin = newPin, error = null, pinMismatch = false) }
    }

    /**
     * Update the confirmation PIN entry.
     */
    fun updateConfirmPin(newPin: String) {
        _uiState.update { it.copy(confirmPin = newPin, error = null, pinMismatch = false) }
    }

    /**
     * Handle PIN completion during PIN set flow.
     * First entry sets the PIN, second entry confirms it.
     */
    fun onPinSetComplete(enteredPin: String) {
        val state = _uiState.value

        if (!state.isConfirmingPin) {
            // First entry — store and move to confirmation
            _uiState.update {
                it.copy(
                    pin = enteredPin,
                    confirmPin = "",
                    isConfirmingPin = true,
                    pinMismatch = false,
                    error = null,
                )
            }
        } else {
            // Second entry — check match
            if (enteredPin == state.pin) {
                // PINs match — generate device keys and encrypt with PIN
                generateAndStoreDeviceKeys(enteredPin)
            } else {
                // Mismatch — reset confirmation
                _uiState.update {
                    it.copy(
                        confirmPin = "",
                        pinMismatch = true,
                        error = null,
                    )
                }
            }
        }
    }

    /**
     * Generate new device keys, encrypt with PIN, and persist.
     */
    private fun generateAndStoreDeviceKeys(pin: String) {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoading = true, error = null) }

            try {
                val newDeviceId = java.util.UUID.randomUUID().toString()
                val encrypted = cryptoService.generateDeviceKeys(newDeviceId, pin)

                // A new device identity: the sigchain head recorded for a previous
                // one is not its, and storeDeviceKeys clears it.
                keystoreService.storeDeviceKeys(encrypted, json)

                // Clear PIN from UI state after successful encryption
                _uiState.update {
                    it.copy(
                        isLoading = false,
                        hasStoredKeys = true,
                        pin = "",
                        confirmPin = "",
                    )
                }

                // Keys exist locally now. If the volunteer entered an invite
                // code, enroll before declaring authentication — the identity
                // is only useful once the server knows it (#1345).
                onIdentityCreated()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isLoading = false,
                        error = e.message ?: "Failed to generate device keys",
                    )
                }
            }
        }
    }

    /**
     * Restore this device's identity from a backup file under a new [pin], and
     * sign in as it. Rust opens the backup and loads the recovered seeds (the
     * X-Wing one included, #3053); only the re-encrypted blob comes back, and it is
     * stored through [storeDeviceKeys], so a sigchain head left by a different
     * identity on this device is cleared rather than failing the restored one's
     * identity check closed (#3051). A head for the same identity is kept.
     */
    fun restoreFromBackup(backupJson: String, credential: String, isRecoveryKey: Boolean, pin: String) {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoading = true, error = null) }
            try {
                val encrypted = cryptoService.restoreBackup(
                    backupJson,
                    credential,
                    isRecoveryKey,
                    pin,
                    java.util.UUID.randomUUID().toString(),
                )
                keystoreService.storeDeviceKeys(encrypted, json)
                _uiState.update {
                    it.copy(
                        isLoading = false,
                        hasStoredKeys = true,
                        isAuthenticated = true,
                        pin = "",
                        confirmPin = "",
                    )
                }
                onIdentityKnownToServer()
                onAuthenticated()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(isLoading = false, error = e.message ?: "Failed to restore the backup")
                }
            }
        }
    }

    /**
     * Attempt to unlock stored keys with the entered PIN.
     * Integrates with PIN brute-force protection when keystoreService
     * is a [KeystoreService] (not in unit tests with InMemoryKeyValueStore).
     */
    fun unlockWithPin(pin: String) {
        viewModelScope.launch {
            // Check lockout state if using real KeystoreService
            val ks = keystoreService as? KeystoreService
            if (ks != null) {
                when (val lockout = ks.checkLockoutState()) {
                    is PinLockoutState.LockedOut -> {
                        _uiState.update {
                            it.copy(
                                isLoading = false,
                                isLockedOut = true,
                                lockoutUntil = lockout.until,
                                error = "Too many failed attempts. Try again later.",
                                pin = "",
                            )
                        }
                        return@launch
                    }
                    is PinLockoutState.Wiped, is PinLockoutState.WipeIncomplete -> {
                        val incomplete = lockout is PinLockoutState.WipeIncomplete
                        stopWorkingForIdentity()
                        _uiState.update {
                            it.copy(
                                isLoading = false,
                                isWiped = true,
                                wipeIncomplete = incomplete,
                                hasStoredKeys = incomplete,
                                error = if (incomplete) {
                                    "Too many failed PIN attempts. The keys could not be wiped."
                                } else {
                                    "Keys wiped due to too many failed PIN attempts."
                                },
                                pin = "",
                            )
                        }
                        return@launch
                    }
                    is PinLockoutState.Unlocked -> { /* proceed */ }
                }
            }

            _uiState.update { it.copy(isLoading = true, error = null) }

            try {
                val storedJson = keystoreService.retrieve(KeystoreService.KEY_ENCRYPTED_KEYS)
                    ?: throw IllegalStateException("No stored keys found")

                val encryptedData = json.decodeFromString<StoredKeyData>(storedJson).toEncrypted()

                cryptoService.unlockWithPin(encryptedData, pin)

                // Success — reset failed attempts
                ks?.resetFailedAttempts()

                _uiState.update {
                    it.copy(
                        isLoading = false,
                        isAuthenticated = true,
                        pin = "",
                        isLockedOut = false,
                        failedAttempts = 0,
                    )
                }
                onIdentityKnownToServer()
                onAuthenticated()
            } catch (e: NativeCryptoLibraryMissingException) {
                // A build fault, not a wrong PIN: say so, and do NOT count it as a failed
                // attempt — those accumulate toward a lockout and ultimately a key wipe.
                _uiState.update {
                    it.copy(
                        isLoading = false,
                        error = e.message,
                        pin = "",
                    )
                }
            } catch (e: Exception) {
                // Record failed attempt for lockout tracking
                val lockoutState = ks?.recordFailedAttempt()
                val failedCount = ks?.getFailedAttemptCount() ?: 0
                if (lockoutState is PinLockoutState.Wiped || lockoutState is PinLockoutState.WipeIncomplete) stopWorkingForIdentity()

                val errorMsg = when (lockoutState) {
                    is PinLockoutState.LockedOut -> "Incorrect PIN. Locked out."
                    is PinLockoutState.Wiped -> "Keys wiped due to too many failed PIN attempts."
                    is PinLockoutState.WipeIncomplete -> "Too many failed PIN attempts. The keys could not be wiped."
                    else -> "Incorrect PIN"
                }

                _uiState.update {
                    it.copy(
                        isLoading = false,
                        error = errorMsg,
                        pin = "",
                        isLockedOut = lockoutState is PinLockoutState.LockedOut,
                        lockoutUntil = (lockoutState as? PinLockoutState.LockedOut)?.until ?: 0L,
                        // An incomplete wipe still ends PIN entry: the wipe screen says the keys
                        // remain, and its reset retries the wipe.
                        isWiped = lockoutState is PinLockoutState.Wiped || lockoutState is PinLockoutState.WipeIncomplete,
                        wipeIncomplete = lockoutState is PinLockoutState.WipeIncomplete,
                        hasStoredKeys = lockoutState !is PinLockoutState.Wiped,
                        failedAttempts = failedCount,
                    )
                }
            }
        }
    }

    /**
     * Reset PIN entry state and clear the authenticated flag.
     *
     * Called on lock (Navigation's `onLock`): the user is back at the PIN
     * unlock screen, so `isAuthenticated` must be false — otherwise
     * PINUnlockScreen's `LaunchedEffect(uiState.isAuthenticated)` would
     * fire immediately and bounce back to Main while locked.
     */
    fun resetPinEntry() {
        _uiState.update { it.resetForLock() }
    }

    /**
     * The device keys were dropped ([CryptoService.lock]) while the app was unlocked.
     * Clears the authenticated state, so the unlock screen stays up until the PIN is
     * entered again instead of bouncing straight back to the dashboard.
     */
    fun onLocked() {
        _uiState.update {
            it.copy(
                isAuthenticated = false,
                hasStoredKeys = keystoreService.contains(KeystoreService.KEY_ENCRYPTED_KEYS),
                pin = "",
                confirmPin = "",
                isConfirmingPin = false,
                pinMismatch = false,
                error = null,
            )
        }
    }

    /**
     * Destroy this device's identity: clear the stored keys, the hub keys and the unlocked
     * state. Irreversible — in the single-device model the only way back is a new invite.
     *
     * Requires a [DestructionConfirmed], which only [DestructionConfirmed.Dialog] mints, so
     * no caller can reach this without the user having confirmed (#2123).
     *
     * The relay is closed first, so nothing it delivers afterwards — an `authenticated`
     * reply to a handshake still in flight, a reconnect — acts for an identity that no
     * longer exists. Waiting for the unlocked screens to be popped (which also disconnects)
     * left a window in which the relay announced CONNECTED for the destroyed identity and
     * its listeners re-read the server with no hub URL (#2527). Storage is cleared before
     * the keys are dropped, so whatever observes the lock sees an identity that no longer
     * exists (login), not one to unlock.
     */
    @Suppress("UNUSED_PARAMETER") // the parameter is the guarantee, not an input
    fun destroyIdentity(confirmation: DestructionConfirmed) {
        clearLocalIdentity()
    }

    /**
     * Drop the residue of a lockout wipe: too many wrong PINs already destroyed the keys
     * ([PinLockoutState.Wiped]), so there is nothing left to confirm destroying. A no-op
     * unless the lockout wipe actually happened — it is not a way around [destroyIdentity].
     */
    fun acknowledgeLockoutWipe() {
        if (!_uiState.value.isWiped) return
        clearLocalIdentity()
    }

    /**
     * Stop what still acts for an identity that is being, or has just been, destroyed: the relay,
     * its SIP accounts and calls (#4295), and the writes it queued, which would otherwise be
     * written back to disk and replayed under the next identity (#3695). Log out, the panic wipe
     * and the PIN lockout all run this; a remote wipe does the same in `DeviceWipeEffect`.
     */
    private fun stopWorkingForIdentity() {
        webSocketService.disconnect()
        sipRegistrar.signOut()
        offlineQueue.clear()
    }

    private fun clearLocalIdentity() {
        // Before the store is cleared: a queue left standing would write itself back into it.
        stopWorkingForIdentity()
        // The store is cleared (synchronously) before the lock: a lock whose native clear fails
        // ends the process (#4065). lock() also clears the server event keys. A clear that did
        // not reach the disk is not reported here as done: the store's own notice
        // (KeystoreService.wipeIncomplete) tells the user the keys remain, over whatever
        // screen comes next.
        if (!keystoreService.clear()) AppLog.e("AuthViewModel", "The identity's keys were not cleared from the disk")
        cryptoService.lock()
        _uiState.value = AuthUiState()
    }

    // ── Biometric unlock helpers ────────────────────────────────────────────

    /**
     * Whether a biometric-protected PIN is stored and ready for decryption.
     */
    fun hasBiometricPIN(): Boolean = biometricKeyStore.hasBiometricPIN()

    /**
     * Get a Cipher initialized for decryption using the stored biometric key IV.
     * Pass this as the BiometricPrompt.CryptoObject to authenticate.
     * Returns null if biometric PIN is not configured, or if the biometric
     * key was invalidated by a change to the device's enrolled biometrics
     * (new fingerprint/face added, or all biometrics removed) — in both
     * cases the caller falls back to PIN entry, which is unaffected.
     */
    fun getBiometricDecryptCipher(): javax.crypto.Cipher? {
        return try {
            biometricKeyStore.getBiometricDecryptCipher()
        } catch (_: BiometricKeyInvalidatedException) {
            null
        }
    }

    /**
     * Called when biometric prompt succeeds and the biometric-protected Cipher is available.
     * Decrypts the stored PIN and uses it to unlock device keys.
     */
    fun onBiometricSuccess(cipher: javax.crypto.Cipher) {
        val pin = biometricKeyStore.decryptPINWithBiometric(cipher) ?: return
        unlockWithPin(pin)
    }
}

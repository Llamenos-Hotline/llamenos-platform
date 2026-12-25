package org.llamenos.hotline.crypto

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import dagger.hilt.android.qualifiers.ApplicationContext
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.llamenos.hotline.logging.AppLog

/**
 * PIN lockout state for brute-force protection.
 *
 * Escalating lockout schedule:
 * - Attempts 1-4: No lockout
 * - Attempts 5-6: 30 seconds
 * - Attempts 7-8: 2 minutes
 * - Attempt 9: 10 minutes
 * - Attempt 10+: All keys wiped
 */
sealed class PinLockoutState {
    /** PIN entry is allowed. [attemptsRemaining] until wipe (max 10). */
    data class Unlocked(val attemptsRemaining: Int) : PinLockoutState()
    /** PIN entry is locked. [until] is the epoch millis when lockout expires. */
    data class LockedOut(val until: Long) : PinLockoutState()
    /** Too many failed attempts — all keys have been wiped. */
    data object Wiped : PinLockoutState()
    /**
     * Too many failed attempts, and the wipe did not reach the disk: the PIN-encrypted keys
     * are still stored on this device (#4065). Never shown as wiped.
     */
    data object WipeIncomplete : PinLockoutState()
}

/**
 * The entries "Clear cache" may delete: preferences, and values the app can
 * fetch again. Every other entry survives [KeystoreService.clearCache], so a
 * record added to the store is kept unless someone lists it here.
 *
 * Never list identity material, verification state (hub chain anchors and held
 * chains, the sigchain head) or work the server has not received yet.
 */
object CacheKeys {
    const val THEME = "theme"
    const val LANGUAGE = "language"
    const val SPOKEN_LANGUAGES = "spoken_languages"
    const val NOTIFY_CALLS = "notify_calls"
    const val NOTIFY_SHIFTS = "notify_shifts"
    const val NOTIFY_GENERAL = "notify_general"
    const val TRANSCRIPTION_ENABLED = "transcription_enabled"
    const val AUTO_LOCK_MINUTES = "auto_lock_minutes"
    const val DEBUG_LOGGING = "debug_logging"
    const val TEXT_INPUT_NOTICE_SEEN = "text-input-notice-seen"
    const val SENTRY_DSN = "sentry_dsn"

    val ALL = setOf(
        THEME, LANGUAGE, SPOKEN_LANGUAGES, NOTIFY_CALLS, NOTIFY_SHIFTS, NOTIFY_GENERAL,
        TRANSCRIPTION_ENABLED, AUTO_LOCK_MINUTES, DEBUG_LOGGING, TEXT_INPUT_NOTICE_SEEN, SENTRY_DSN,
    )
}

/**
 * KeystoreService provides encrypted persistent storage backed by Android Keystore.
 *
 * Uses [EncryptedSharedPreferences] with a hardware-backed [MasterKey] (AES-256-GCM).
 * All values are encrypted at rest with key material that never leaves the Keystore.
 * Requests StrongBox hardware backing where available (graceful fallback on unsupported devices).
 *
 * Storage layout:
 * - "encrypted-keys"      — PIN-encrypted device keys JSON (EncryptedDeviceKeys serialized)
 * - "hub-url"             — Server endpoint URL
 * - "device-id"           — Unique device identifier
 * - "signing-pubkey"      — Ed25519 signing public key hex (for display when locked)
 * - "encryption-pubkey"   — X25519 encryption public key hex (for display when locked)
 * - "biometric-enabled"   — Whether biometric unlock is configured
 * - "failed_attempts"     — PIN brute-force attempt counter
 * - "lockout_until"       — Epoch millis when lockout expires
 */
@Singleton
class KeystoreService @Inject constructor(
    @ApplicationContext private val context: Context,
) : KeyValueStore, BiometricKeyStore {

    private val masterKey: MasterKey by lazy {
        try {
            MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .setRequestStrongBoxBacked(true)
                .build()
        } catch (_: Exception) {
            // StrongBox not available on this device — fall back to TEE-backed key
            MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
        }
    }

    private val prefs: SharedPreferences by lazy {
        EncryptedSharedPreferences.create(
            context,
            PREFS_FILE_NAME,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        ).also(::finishPendingWipe)
    }

    private val _wipeIncomplete = MutableStateFlow(false)

    /**
     * Whether a clear or wipe of this store did not reach the disk, and the user has not yet
     * dismissed the notice that says so (#4065). The PIN-encrypted keys are then still on the
     * device, though this process no longer reads them: a failed commit has already emptied
     * the in-memory copy.
     */
    val wipeIncomplete: StateFlow<Boolean> = _wipeIncomplete.asStateFlow()

    /** The user has read the notice behind [wipeIncomplete]. */
    fun acknowledgeWipeIncomplete() {
        _wipeIncomplete.value = false
    }

    /**
     * The identities ([identityOf]) a clear that failed in THIS run was meant to destroy, or
     * null. Kept in memory because a failed commit has already emptied the store's in-memory
     * copy: from here on this process cannot read what is still on the disk, so the identities
     * are remembered from before the clear. A set, because an identity written after the
     * failure and wiped in turn may be on the disk as well.
     */
    private var unfinishedWipe: Set<String>? = null

    /** Serialises clears and writes against [unfinishedWipe]. Never held while opening the store. */
    private val wipeLock = Any()

    /**
     * Deletes every entry, synchronously, and answers whether that reached the disk. A clear
     * that did not is tried once more; if that fails too, [wipeIncomplete] tells the user the
     * keys are still on the device. Synchronous because a lock that follows may end the
     * process (#4065), and a write still queued then never reaches the disk.
     */
    private fun clearToDisk(what: String, target: SharedPreferences = prefs): Boolean = synchronized(wipeLock) {
        clearToDiskLocked(what, target)
    }

    private fun clearToDiskLocked(what: String, target: SharedPreferences): Boolean {
        val current = identityOf(target)
        val doomed = (unfinishedWipe.orEmpty() + current - NO_IDENTITY).ifEmpty { setOf(NO_IDENTITY) }
        // Written ahead of the clear, apart from the store, so a clear that fails, or a process
        // that dies part-way through it, is finished the next time the store opens. It names
        // the identities it is for, so it can never destroy one created after it.
        if (!pendingWipe.edit().putStringSet(KEY_WIPE_PENDING, doomed).commit()) {
            AppLog.e(TAG, "The pending-wipe flag did not reach the disk", detail = what)
        }
        if (target.edit().clear().commit() || target.edit().clear().commit()) {
            unfinishedWipe = null
            forgetPendingWipe(what)
            return true
        }
        unfinishedWipe = doomed
        AppLog.e(TAG, "A keystore clear did not reach the disk; the stored keys remain", detail = what)
        _wipeIncomplete.value = true
        return false
    }

    /**
     * Removes the pending-wipe flag once its clear is done. A removal that does not reach the
     * disk leaves a flag naming identities that are gone; [finishPendingWipe] drops it at the
     * next launch rather than act on it.
     */
    private fun forgetPendingWipe(what: String) {
        if (!pendingWipe.edit().remove(KEY_WIPE_PENDING).commit() &&
            !pendingWipe.edit().remove(KEY_WIPE_PENDING).commit()
        ) {
            AppLog.w(TAG, "The pending-wipe flag could not be removed; the next launch drops it", detail = what)
        }
    }

    /**
     * Whether a clear has not yet reached the disk ([clearToDisk]). Plain preferences, apart
     * from the store, holding nothing but the doomed identities' [identityOf]: a wipe the user
     * or an admin asked for stays asked for until it is done.
     */
    private val pendingWipe: SharedPreferences by lazy {
        context.getSharedPreferences(PENDING_WIPE_PREFS, Context.MODE_PRIVATE)
    }

    /**
     * Finishes a clear an earlier run did not get to the disk, as the store opens (once per
     * process, before anything reads it): the keys left behind are ones someone asked to
     * destroy, so the app must never offer to unlock them. It acts only on an identity the
     * clear was for. A flag naming none of the identity stored now is left over from a clear
     * that did reach the disk (only the flag's removal did not), and that identity was created
     * since: the flag is dropped, never acted on. A clear that fails again tells the user
     * ([wipeIncomplete]).
     */
    private fun finishPendingWipe(store: SharedPreferences) {
        val doomed = pendingWipe.getStringSet(KEY_WIPE_PENDING, null)?.toSet() ?: return
        synchronized(wipeLock) {
            if (identityOf(store) in doomed) {
                unfinishedWipe = doomed
                clearToDiskLocked("Finishing an interrupted wipe", store)
            } else {
                AppLog.w(TAG, "Dropping a pending-wipe flag for an identity that is no longer stored")
                forgetPendingWipe("Dropping a stale pending-wipe flag")
            }
        }
    }

    /**
     * Store a string value under the given key. The value is encrypted at rest.
     */
    override fun store(key: String, value: String) {
        val store = prefs
        synchronized(wipeLock) {
            if (unfinishedWipe == null) {
                store.edit().putString(key, value).apply()
                return
            }
            // A clear failed earlier in this run, and emptied the in-memory copy: everything it
            // holds now was written since. The clear is never run again over it (that would
            // destroy what was written since, a new identity included). This write is committed
            // instead: a commit writes the whole in-memory copy over the file, so once one
            // reaches the disk, nothing the clear was meant to destroy is left there.
            if (store.edit().putString(key, value).commit()) {
                unfinishedWipe = null
                forgetPendingWipe("A write after a failed clear reached the disk")
            }
        }
    }

    /**
     * Retrieve a previously stored value, or null if the key does not exist.
     */
    override fun retrieve(key: String): String? {
        return prefs.getString(key, null)
    }

    /**
     * Delete a single key-value pair.
     */
    override fun delete(key: String) {
        prefs.edit().remove(key).apply()
    }

    /**
     * Clear all stored values. Used during account reset / logout. Answers whether the clear
     * reached the disk (see [clearToDisk]).
     */
    override fun clear(): Boolean = clearToDisk("Clearing the keystore")

    /**
     * Check whether a key exists in the store.
     */
    override fun contains(key: String): Boolean {
        return prefs.contains(key)
    }

    /**
     * Delete the [CacheKeys] entries and nothing else.
     */
    fun clearCache() {
        val editor = prefs.edit()
        CacheKeys.ALL.forEach(editor::remove)
        editor.apply()
    }

    // ---- PIN Brute-Force Protection ----

    /**
     * Check the current lockout state before allowing a PIN attempt.
     *
     * @return Current [PinLockoutState]:
     *   - [PinLockoutState.Unlocked] if PIN entry is allowed
     *   - [PinLockoutState.LockedOut] if the user must wait
     *   - [PinLockoutState.Wiped] if keys were wiped due to too many attempts
     *   - [PinLockoutState.WipeIncomplete] if that wipe still does not reach the disk
     */
    fun checkLockoutState(): PinLockoutState {
        val attempts = prefs.getInt(KEY_FAILED_ATTEMPTS, 0)
        if (attempts >= MAX_ATTEMPTS) {
            // A completed wipe clears this counter too, so it is only still here when the
            // lockout's wipe did not reach the disk: the keys are still stored. Try it again,
            // and say "wiped" only if it takes (#4065).
            return if (wipeAllKeys()) PinLockoutState.Wiped else PinLockoutState.WipeIncomplete
        }

        val lockoutUntil = prefs.getLong(KEY_LOCKOUT_UNTIL, 0L)
        if (lockoutUntil > 0 && System.currentTimeMillis() < lockoutUntil) {
            return PinLockoutState.LockedOut(lockoutUntil)
        }

        return PinLockoutState.Unlocked(MAX_ATTEMPTS - attempts)
    }

    /**
     * Record a failed PIN attempt and return the resulting lockout state.
     *
     * Escalating lockout schedule:
     * - Attempts 1-4: no lockout
     * - Attempts 5-6: 30 second lockout
     * - Attempts 7-8: 2 minute lockout
     * - Attempt 9: 10 minute lockout
     * - Attempt 10+: wipe all keys
     */
    fun recordFailedAttempt(): PinLockoutState {
        val attempts = prefs.getInt(KEY_FAILED_ATTEMPTS, 0) + 1
        prefs.edit().putInt(KEY_FAILED_ATTEMPTS, attempts).apply()

        val lockoutMs = when (attempts) {
            in 1..4 -> 0L
            in 5..6 -> 30_000L
            in 7..8 -> 120_000L
            9 -> 600_000L
            else -> return if (wipeAllKeys()) PinLockoutState.Wiped else PinLockoutState.WipeIncomplete
        }

        if (lockoutMs > 0) {
            val lockoutUntil = System.currentTimeMillis() + lockoutMs
            prefs.edit().putLong(KEY_LOCKOUT_UNTIL, lockoutUntil).apply()
            return PinLockoutState.LockedOut(lockoutUntil)
        }

        return PinLockoutState.Unlocked(MAX_ATTEMPTS - attempts)
    }

    /**
     * Reset failed attempt counter after a successful PIN unlock.
     */
    fun resetFailedAttempts() {
        prefs.edit()
            .putInt(KEY_FAILED_ATTEMPTS, 0)
            .putLong(KEY_LOCKOUT_UNTIL, 0L)
            .apply()
    }

    /**
     * Get the current failed attempt count (for display purposes).
     */
    fun getFailedAttemptCount(): Int {
        return prefs.getInt(KEY_FAILED_ATTEMPTS, 0)
    }

    /**
     * Destroy all encrypted storage. Called during remote device wipe.
     * Removes all EncryptedSharedPreferences entries and invalidates the MasterKey.
     * Answers whether the entries' removal reached the disk (see [clearToDisk]); the
     * Keystore keys are deleted either way.
     */
    fun wipeAll(): Boolean {
        // Clear ALL EncryptedSharedPreferences — no hardcoded key list.
        val cleared = clearToDisk("Wiping the keystore")
        // Also delete the MasterKey and wake key from AndroidKeyStore
        try {
            val keyStore = java.security.KeyStore.getInstance("AndroidKeyStore")
            keyStore.load(null)
            keyStore.deleteEntry("_androidx_security_master_key_")
            keyStore.deleteEntry(WAKE_KEY_ALIAS)
        } catch (_: Exception) {
            // KeyStore may not be available on all devices
        }
        return cleared
    }

    /**
     * Wipe all stored keys. Called when max PIN attempts are exceeded.
     * This is a destructive, irrecoverable operation. Answers whether it reached the disk.
     */
    private fun wipeAllKeys(): Boolean = clearToDisk("Wiping the keys")

    // ── Biometric-protected PIN storage ─────────────────────────────────────

    /**
     * Store the PIN encrypted with a biometric-protected AndroidKeystore key.
     * The caller must pass the [Cipher] from a successful [BiometricPrompt] auth
     * (in encryption mode) and the [pin] to encrypt.
     *
     * Call this during biometric enrollment (when the user first enables biometric unlock).
     */
    override fun storePINForBiometric(cipher: Cipher, pin: String) {
        val encrypted = cipher.doFinal(pin.toByteArray(Charsets.UTF_8))
        val iv = cipher.iv
        prefs.edit()
            .putString(KEY_BIOMETRIC_ENCRYPTED_PIN, android.util.Base64.encodeToString(encrypted, android.util.Base64.NO_WRAP))
            .putString(KEY_BIOMETRIC_PIN_IV, android.util.Base64.encodeToString(iv, android.util.Base64.NO_WRAP))
            .apply()
    }

    /**
     * Decrypt the stored PIN using the [Cipher] from a successful [BiometricPrompt] auth
     * (in decryption mode). Returns null if no biometric PIN has been stored.
     */
    override fun decryptPINWithBiometric(cipher: Cipher): String? {
        val encryptedB64 = prefs.getString(KEY_BIOMETRIC_ENCRYPTED_PIN, null) ?: return null
        val encrypted = android.util.Base64.decode(encryptedB64, android.util.Base64.NO_WRAP)
        return String(cipher.doFinal(encrypted), Charsets.UTF_8)
    }

    /**
     * Whether a biometric-protected PIN is stored.
     */
    override fun hasBiometricPIN(): Boolean = prefs.contains(KEY_BIOMETRIC_ENCRYPTED_PIN)

    /**
     * Create (or get existing) the AndroidKeystore AES-256-GCM key for biometric PIN encryption.
     * The key requires biometric authentication to use.
     */
    fun getOrCreateBiometricKey(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").also { it.load(null) }
        ks.getKey(BIOMETRIC_KEY_ALIAS, null)?.let { return it as SecretKey }

        fun spec(strongBox: Boolean) = KeyGenParameterSpec.Builder(
            BIOMETRIC_KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(BIOMETRIC_KEY_SIZE)
            .setUserAuthenticationRequired(true)
            .setInvalidatedByBiometricEnrollment(true)
            .apply {
                // setIsStrongBoxBacked requires API 28 — gate with version check so lint is satisfied.
                if (strongBox && android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) {
                    setIsStrongBoxBacked(true)
                }
            }
            .build()

        // Request StrongBox hardware backing where available. A device without one reports it from
        // generateKey(), not from build(), so the fallback must wrap generateKey(): a ProviderException
        // (StrongBoxUnavailableException is one, and loading it needs API 28) retries on the TEE.
        val keyGen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        return try {
            keyGen.init(spec(strongBox = true))
            keyGen.generateKey()
        } catch (_: java.security.ProviderException) {
            keyGen.init(spec(strongBox = false))
            keyGen.generateKey()
        }
    }

    /**
     * Get a [Cipher] initialized for encryption with the biometric key.
     * Pass this Cipher as the [BiometricPrompt.CryptoObject] for biometric enrollment.
     *
     * If a key from a prior enrollment was invalidated by a biometric change
     * (new fingerprint/face enrolled, or all biometrics removed), it is wiped
     * and a fresh key is minted — a new enrollment should never be blocked by
     * stale material left over from an old one.
     */
    override fun getBiometricEncryptCipher(): Cipher {
        return try {
            initEncryptCipher(getOrCreateBiometricKey())
        } catch (_: android.security.keystore.KeyPermanentlyInvalidatedException) {
            clearBiometricKeyMaterial()
            initEncryptCipher(getOrCreateBiometricKey())
        }
    }

    private fun initEncryptCipher(key: SecretKey): Cipher =
        Cipher.getInstance(BIOMETRIC_TRANSFORMATION).also { it.init(Cipher.ENCRYPT_MODE, key) }

    /**
     * Get a [Cipher] initialized for decryption using the stored IV.
     * Pass this Cipher as the [BiometricPrompt.CryptoObject] for biometric unlock.
     * Returns null if no biometric PIN IV is stored.
     *
     * @throws BiometricKeyInvalidatedException if a PIN is enrolled but the
     *   AndroidKeystore key was invalidated by a biometric change since it
     *   was created (`setInvalidatedByBiometricEnrollment(true)`). The stale
     *   enrollment is wiped before this throws, so the caller can fall back
     *   to PIN entry immediately.
     */
    override fun getBiometricDecryptCipher(): Cipher? {
        val ivB64 = prefs.getString(KEY_BIOMETRIC_PIN_IV, null) ?: return null
        val iv = android.util.Base64.decode(ivB64, android.util.Base64.NO_WRAP)
        val key = getOrCreateBiometricKey()
        return try {
            Cipher.getInstance(BIOMETRIC_TRANSFORMATION).also {
                it.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(BIOMETRIC_GCM_TAG_LENGTH, iv))
            }
        } catch (e: android.security.keystore.KeyPermanentlyInvalidatedException) {
            removeBiometricPIN()
            throw BiometricKeyInvalidatedException(e)
        }
    }

    /**
     * Wipe all biometric-enrolled PIN material: the encrypted PIN blob, its
     * IV, and the AndroidKeystore key itself. Used for explicit
     * un-enrollment from Settings and for cleanup after a detected key
     * invalidation. Never touches the PIN-encrypted device keys — PIN
     * unlock is completely unaffected.
     */
    override fun removeBiometricPIN() {
        prefs.edit()
            .remove(KEY_BIOMETRIC_ENCRYPTED_PIN)
            .remove(KEY_BIOMETRIC_PIN_IV)
            .apply()
        clearBiometricKeyMaterial()
    }

    private fun clearBiometricKeyMaterial() {
        try {
            val keyStore = KeyStore.getInstance("AndroidKeyStore").also { it.load(null) }
            keyStore.deleteEntry(BIOMETRIC_KEY_ALIAS)
        } catch (_: Exception) {
            // KeyStore may not be available on all devices/test environments.
        }
    }

    companion object {
        private const val PREFS_FILE_NAME = "llamenos_secure_prefs"
        private const val PENDING_WIPE_PREFS = "key_wipe_pending"
        private const val KEY_WIPE_PENDING = "wipe_pending_for"
        private const val NO_IDENTITY = "none"

        /**
         * Names the identity [store] holds, for the pending-wipe flag: a SHA-256 of its
         * PIN-encrypted keys (already ciphertext, so the hash says nothing about the user), or
         * [NO_IDENTITY]. A new identity has new keys, so it never matches a doomed one.
         */
        internal fun identityOf(store: SharedPreferences): String {
            val keys = store.getString(KEY_ENCRYPTED_KEYS, null) ?: return NO_IDENTITY
            return java.security.MessageDigest.getInstance("SHA-256")
                .digest(keys.toByteArray(Charsets.UTF_8))
                .joinToString("") { "%02x".format(it) }
        }

        /** Maximum PIN attempts before key wipe. */
        const val MAX_ATTEMPTS = 10

        // Well-known storage keys
        const val KEY_ENCRYPTED_KEYS = "encrypted-keys"
        const val KEY_HUB_URL = "hub-url"
        const val KEY_DEVICE_ID = "device-id"
        const val KEY_SIGNING_PUBKEY = "signing-pubkey"
        const val KEY_ENCRYPTION_PUBKEY = "encryption-pubkey"
        const val KEY_BIOMETRIC_ENABLED = "biometric-enabled"
        /**
         * `user:seq:hash` of the last user-sigchain head this device verified.
         * A chain the server later serves that does not extend it (empty, shorter,
         * or another hash at that seq) is refused, never re-initialised (#2496).
         */
        const val KEY_SIGCHAIN_HEAD = "sigchain-head"

        // PIN lockout keys
        const val KEY_FAILED_ATTEMPTS = "failed_attempts"
        const val KEY_LOCKOUT_UNTIL = "lockout_until"

        /** AndroidKeyStore alias for the wake key encryption key. */
        const val WAKE_KEY_ALIAS = "llamenos-wake-key"

        // Biometric PIN storage keys and config
        const val BIOMETRIC_KEY_ALIAS = "llamenos_biometric_pin_key"
        const val KEY_BIOMETRIC_ENCRYPTED_PIN = "biometric_encrypted_pin"
        const val KEY_BIOMETRIC_PIN_IV = "biometric_pin_iv"
        private const val BIOMETRIC_TRANSFORMATION = "AES/GCM/NoPadding"
        private const val BIOMETRIC_KEY_SIZE = 256
        private const val BIOMETRIC_GCM_TAG_LENGTH = 128
        private const val TAG = "KeystoreService"
    }
}

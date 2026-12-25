package org.llamenos.hotline.crypto

import androidx.annotation.CheckResult

/**
 * Interface for encrypted key-value storage.
 *
 * Implemented by [KeystoreService] (Android Keystore-backed EncryptedSharedPreferences)
 * and [InMemoryKeyValueStore] (for unit tests).
 */
interface KeyValueStore {
    fun store(key: String, value: String)
    fun retrieve(key: String): String?
    fun delete(key: String)
    /**
     * Deletes every entry, and answers whether the deletion reached the disk. When it did
     * not, an entry this process no longer reads may still be on disk, and back on the next
     * launch (#4065): never report the store as cleared then.
     */
    @CheckResult
    fun clear(): Boolean
    fun contains(key: String): Boolean
}

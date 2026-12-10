package org.llamenos.hotline.crypto

import android.app.Application
import android.content.Context
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import io.mockk.every
import io.mockk.mockk
import io.mockk.mockkConstructor
import io.mockk.mockkStatic
import io.mockk.unmockkAll
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.hub.HubChainService
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/**
 * "Clear cache" on the real [KeystoreService] (#3724). Only the Keystore-backed
 * preferences factory is replaced — Robolectric has no AndroidKeyStore — so the
 * method under test runs as it ships.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class KeystoreServiceClearCacheTest {

    private lateinit var service: KeystoreService

    @Before
    fun setUp() {
        val context = RuntimeEnvironment.getApplication()
        val plain = context.getSharedPreferences("clear-cache-test", Context.MODE_PRIVATE)
        mockkConstructor(MasterKey.Builder::class)
        every { anyConstructed<MasterKey.Builder>().build() } returns mockk()
        mockkStatic(EncryptedSharedPreferences::class)
        every {
            EncryptedSharedPreferences.create(any<Context>(), any(), any<MasterKey>(), any(), any())
        } returns plain
        service = KeystoreService(context)
    }

    @After
    fun tearDown() = unmockkAll()

    private fun storeAll(entries: Map<String, String>) =
        entries.forEach { (key, value) -> service.store(key, value) }

    private fun assertAllSurvive(entries: Map<String, String>) =
        entries.forEach { (key, value) -> assertEquals(key, value, service.retrieve(key)) }

    @Test
    fun `hub chain anchors and held chains survive`() {
        val chain = mapOf(
            HubChainService.KEY_ANCHORS to "anchors",
            HubChainService.KEY_HELD_PREFIX + "hub-a" to "held-a",
            HubChainService.KEY_HELD_PREFIX + "hub-b" to "held-b",
        )
        storeAll(chain)

        service.clearCache()

        assertAllSurvive(chain)
    }

    @Test
    fun `identity records and unsent work survive`() {
        val records = mapOf(
            KeystoreService.KEY_ENCRYPTED_KEYS to "encrypted",
            KeystoreService.KEY_HUB_URL to "https://hub.example.org",
            KeystoreService.KEY_DEVICE_ID to "device",
            KeystoreService.KEY_SIGNING_PUBKEY to "signing",
            KeystoreService.KEY_ENCRYPTION_PUBKEY to "encryption",
            KeystoreService.KEY_BIOMETRIC_ENABLED to "true",
            KeystoreService.KEY_SIGCHAIN_HEAD to "head",
            KeystoreService.KEY_BIOMETRIC_ENCRYPTED_PIN to "pin-blob",
            KeystoreService.KEY_BIOMETRIC_PIN_IV to "pin-iv",
            WakeKeyService.KEY_WAKE_SECRET to "wake-blob",
            WakeKeyService.KEY_WAKE_PUBKEY to "wake-public",
            "offline-queue" to "[queued]",
            "push-endpoint" to "https://push.example.org/topic",
            "push-endpoint-backend-pending" to "1",
        )
        storeAll(records)

        service.clearCache()

        assertAllSurvive(records)
    }

    @Test
    fun `a record nobody has listed survives`() {
        service.store("a-record-added-later", "value")

        service.clearCache()

        assertEquals("value", service.retrieve("a-record-added-later"))
    }

    @Test
    fun `failed PIN attempts survive`() {
        repeat(3) { service.recordFailedAttempt() }

        service.clearCache()

        assertEquals(3, service.getFailedAttemptCount())
    }

    @Test
    fun `preferences and re-fetchable values are cleared`() {
        val cached = listOf(
            "theme", "language", "spoken_languages",
            "notify_calls", "notify_shifts", "notify_general",
            "transcription_enabled", "auto_lock_minutes", "debug_logging",
            "text-input-notice-seen", "sentry_dsn",
        )
        cached.forEach { service.store(it, "value") }

        service.clearCache()

        cached.forEach { assertNull(it, service.retrieve(it)) }
    }
}

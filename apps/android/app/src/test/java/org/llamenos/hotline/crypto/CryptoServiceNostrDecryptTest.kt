package org.llamenos.hotline.crypto

import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * Unit tests for Nostr event decryption via CryptoService.
 *
 * These tests run on JVM where the native llamenos_core library is NOT available.
 * They verify the API contract: all decrypt methods return null (graceful degradation),
 * and methods that require native lib throw [IllegalStateException].
 *
 * Full roundtrip tests (encrypt → set key → decrypt) require the native library
 * and run as Android instrumented tests or Rust-side ffi_v3 tests.
 */
class CryptoServiceNostrDecryptTest {

    private lateinit var cryptoService: CryptoService

    @Before
    fun setup() {
        cryptoService = CryptoService()
        assertFalse(cryptoService.nativeLibLoaded)
    }

    // ---- setServerEventKeys hard-fail ----

    @Test
    fun `openServerEvent returns null without native lib`() {
        assertNull(cryptoService.openServerEvent("hub-1", 1000, 1L, "deadbeef"))
    }

    @Test(expected = IllegalStateException::class)
    fun `setServerEventKeys throws without native lib`() {
        cryptoService.setServerEventKeys(
            listOf(org.llamenos.core.ServerEventKey(hubId = "hub-1", epoch = 1uL, keyHex = "aa".repeat(32))),
        )
    }
}

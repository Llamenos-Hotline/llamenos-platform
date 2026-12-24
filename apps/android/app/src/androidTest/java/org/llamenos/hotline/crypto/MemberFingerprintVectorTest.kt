package org.llamenos.hotline.crypto

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith

/**
 * `packages/crypto/tests/fixtures/member-fingerprint.json` (#3971) through this app's
 * production path: [CryptoService.memberKeyFingerprint] over UniFFI. Each positive must
 * yield the fingerprint the crate, desktop and iOS assert for the same key; each negative
 * is refused with its closed rejection code.
 *
 * Runs on a device/emulator with the native library. No server.
 */
@RunWith(AndroidJUnit4::class)
class MemberFingerprintVectorTest {

    private val fixture: JsonObject =
        InstrumentationRegistry.getInstrumentation().context.assets
            .open("member-fingerprint.json").bufferedReader()
            .use { Json.parseToJsonElement(it.readText()).jsonObject }

    private fun codeOf(e: CryptoException): String = when (e.cause) {
        is org.llamenos.core.CryptoException.InvalidFormat,
        is org.llamenos.core.CryptoException.HexException,
        is org.llamenos.core.CryptoException.InvalidPublicKey -> "invalid_format"
        else -> "invalid_input"
    }

    @Test
    fun positivesYieldTheCratesFingerprint() {
        val positives = fixture.getValue("positives").jsonArray
        assertEquals(4, positives.size)
        for (p in positives.map { it.jsonObject }) {
            assertEquals(
                p.getValue("name").jsonPrimitive.content,
                p.getValue("fingerprint").jsonPrimitive.content,
                CryptoService().memberKeyFingerprint(p.getValue("signingPubkey").jsonPrimitive.content),
            )
        }
    }

    @Test
    fun negativesAreRefusedWithTheirCode() {
        val negatives = fixture.getValue("negatives").jsonArray
        assertEquals(7, negatives.size)
        for (n in negatives.map { it.jsonObject }) {
            val name = n.getValue("name").jsonPrimitive.content
            try {
                CryptoService().memberKeyFingerprint(n.getValue("signingPubkey").jsonPrimitive.content)
                fail("$name: accepted")
            } catch (e: CryptoException) {
                assertEquals(name, n.getValue("expect").jsonPrimitive.content, codeOf(e))
            }
        }
    }
}

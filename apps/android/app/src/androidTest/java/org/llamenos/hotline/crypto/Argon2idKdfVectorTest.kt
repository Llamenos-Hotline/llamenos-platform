package org.llamenos.hotline.crypto

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.core.EncryptedKeyData

/**
 * `packages/crypto/tests/fixtures/argon2id-kdf-vectors.json` (#3281) through this app's
 * production PIN reader, `decryptWithPin` over UniFFI. Each `pinBlob` is sealed under the
 * Argon2id key its parameter set derives.
 *
 * Instrumented tests load the debug-variant library, a `test-kdf` build (1 MiB, 1 pass,
 * 1 lane — see `build.gradle.kts`), so the `test-kdf` blob opens to its `keyMaterial`
 * and every production blob is refused as a wrong PIN. Deriving at all also starts the
 * crate's Argon2id lane pool inside the app process — the thread spawn #3281 asks to be
 * proved on Android.
 *
 * Runs on a device/emulator with the native library. No server.
 */
@RunWith(AndroidJUnit4::class)
class Argon2idKdfVectorTest {

    private val fixture: JsonObject =
        InstrumentationRegistry.getInstrumentation().context.assets
            .open("argon2id-kdf-vectors.json").bufferedReader()
            .use { Json.parseToJsonElement(it.readText()).jsonObject }

    private fun JsonObject.str(key: String): String = getValue(key).jsonPrimitive.content

    @Test
    fun thePinReaderOpensTheTestKdfBlobAndRefusesEveryProductionOne() {
        var opened = 0
        var refused = 0
        for (element in fixture.getValue("vectors").jsonArray) {
            val v = element.jsonObject
            val blob = v["pinBlob"]?.jsonObject ?: continue
            val data = EncryptedKeyData(
                salt = blob.str("salt"),
                iterations = blob.str("iterations").toUInt(),
                nonce = blob.str("nonce"),
                ciphertext = blob.str("ciphertext"),
                pubkey = blob.str("pubkey"),
            )
            val credential = v.str("credential")
            if (v.str("paramSet") == "test-kdf") {
                assertEquals(v.str("keyMaterial"), org.llamenos.core.decryptWithPin(data, credential))
                opened++
            } else {
                try {
                    org.llamenos.core.decryptWithPin(data, credential)
                    fail("${v.str("paramSet")} blob opened on a test-kdf build")
                } catch (e: org.llamenos.core.CryptoException.WrongPin) {
                    refused++
                }
            }
        }
        assertTrue("no test-kdf blob", opened >= 1)
        assertTrue("no production blob", refused >= 1)
    }
}

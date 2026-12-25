package org.llamenos.hotline.crypto

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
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
 * `packages/crypto/tests/fixtures/argon2id-kdf-vectors.json` (#3281, #4052) through the entry
 * points this app really calls. Every blob in a vector is sealed under the Argon2id key its
 * parameter set derives.
 *
 * Instrumented tests load the debug-variant library, which is a `test-kdf` build (1 MiB, 1 pass,
 * 1 lane; see `build.gradle.kts`). It is x86_64 for the emulator, and a production `--release` build
 * of the crate refuses `test-kdf` at compile time.
 * - **Unlock** ([CryptoService.unlockWithPin], i.e. `mobileUnlock` → `unlock_device_keys`) derives at
 *   the BUILD's parameters. So the `test-kdf` `deviceKeys` blob opens, to the vector's device, and
 *   every production blob is refused as a wrong PIN.
 * - **Restore** ([CryptoService.restoreBackup], i.e. `mobileRestoreBackupAndLoad` → `open_backup`)
 *   derives at the parameters the backup file records. So every vector's backup restores, and this
 *   library runs production Argon2id (64 MiB, 3 passes, 4 lanes) plus the 8- and 3-lane sets, on
 *   the crate's lane pool inside the app process. A production 4-lane output that moved on Android
 *   fails here, even on this test-kdf library.
 * - `decryptWithPin` is exported but no app unlocks with it. It follows the unlock rule.
 *
 * Runs on a device/emulator with the native library. No server.
 */
@RunWith(AndroidJUnit4::class)
class Argon2idKdfVectorTest {

    private val fixture: JsonObject =
        InstrumentationRegistry.getInstrumentation().context.assets
            .open("argon2id-kdf-vectors.json").bufferedReader()
            .use { Json.parseToJsonElement(it.readText()).jsonObject }

    private val vectors: List<JsonObject> = fixture.getValue("vectors").jsonArray.map { it.jsonObject }

    private fun JsonObject.str(key: String): String = getValue(key).jsonPrimitive.content

    private fun JsonObject.obj(key: String): JsonObject = getValue(key).jsonObject

    private fun JsonObject.pubkeys(): Triple<String, String, String> =
        Triple(str("signingPubkeyHex"), str("encryptionPubkeyHex"), str("kemPubkeyHex"))

    private fun DeviceKeyState.pubkeys(): Triple<String, String, String> =
        Triple(signingPubkeyHex, encryptionPubkeyHex, kemPubkeyHex)

    private fun JsonObject.deviceKeyState(): DeviceKeyState = DeviceKeyState(
        deviceId = str("deviceId"),
        signingPubkeyHex = str("signingPubkeyHex"),
        encryptionPubkeyHex = str("encryptionPubkeyHex"),
        kemPubkeyHex = str("kemPubkeyHex"),
    )

    private fun JsonObject.encryptedDeviceKeys(): EncryptedDeviceKeys = EncryptedDeviceKeys(
        kdfVersion = str("kdfVersion").toUByte(),
        salt = str("salt"),
        argon2MCost = str("argon2MCost").toUInt(),
        argon2TCost = str("argon2TCost").toUInt(),
        argon2PCost = str("argon2PCost").toUInt(),
        nonce = str("nonce"),
        ciphertext = str("ciphertext"),
        state = obj("state").deviceKeyState(),
    )

    private fun service(): CryptoService = CryptoService().also {
        assertTrue(
            "the native crypto library must be loaded — this test is worthless against a mock",
            it.nativeLibLoaded,
        )
    }

    @Test
    fun theProductionUnlockOpensTheTestKdfBlobAndRefusesEveryProductionOne() = runBlocking {
        var opened = 0
        var refused = 0
        for (v in vectors) {
            val blob = v["deviceKeys"]?.jsonObject?.encryptedDeviceKeys() ?: continue
            val svc = service()
            val credential = v.str("credential")
            if (v.str("paramSet") == "test-kdf") {
                val state = svc.unlockWithPin(blob, credential)
                assertEquals(v.obj("deviceState").pubkeys(), state.pubkeys())
                opened++
            } else {
                try {
                    svc.unlockWithPin(blob, credential)
                    fail("${v.str("paramSet")} device-key blob opened on a test-kdf build")
                } catch (e: CryptoException) {
                    assertTrue(
                        "expected WrongPin from the crate, got ${e.cause}",
                        e.cause is org.llamenos.core.CryptoException.WrongPin,
                    )
                    refused++
                }
            }
            svc.lock()
        }
        assertTrue("no test-kdf device-key blob", opened >= 1)
        assertTrue("no production device-key blob", refused >= 1)
    }

    @Test
    fun theProductionRestoreRunsEveryParameterSetTheBackupRecordsProductionIncluded() = runBlocking {
        val restoredSets = mutableListOf<String>()
        for (v in vectors) {
            val svc = service()
            val restored = svc.restoreBackup(
                backupJson = v.str("backupJson"),
                credential = v.str("credential"),
                isRecoveryKey = false,
                newPin = "13572468",
                deviceId = "argon2id-kat-restored",
            )
            val set = "${v.str("paramSet")} ${v.str("mCostKib")}/${v.str("tCost")}/${v.str("pCost")}"
            assertEquals(set, v.obj("deviceState").pubkeys(), restored.state.pubkeys())
            restoredSets += set
            svc.lock()
        }
        assertTrue("no production 4-lane backup: $restoredSets", "production 65536/3/4" in restoredSets)
        assertTrue("no test-kdf backup: $restoredSets", "test-kdf 1024/1/1" in restoredSets)
    }

    @Test
    fun decryptWithPinOpensTheTestKdfBlobAndRefusesEveryProductionOne() {
        var opened = 0
        var refused = 0
        for (v in vectors) {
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

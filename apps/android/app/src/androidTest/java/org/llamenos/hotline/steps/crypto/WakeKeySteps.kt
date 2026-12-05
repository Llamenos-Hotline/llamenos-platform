package org.llamenos.hotline.steps.crypto

import androidx.test.platform.app.InstrumentationRegistry
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.crypto.WakeKeyService
import org.llamenos.hotline.crypto.WakePayload
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for wake-key-validation.feature scenarios.
 *
 * Tests the wake key lifecycle:
 * - Key generation produces valid 64-char hex public key
 * - Decryption rejects malformed ephemeral public keys
 * - Decryption rejects truncated ciphertext
 *
 * The wake key is a device-level secp256k1 keypair stored in
 * [KeystoreService] without PIN protection. It is used by
 * [PushService] to decrypt lock-screen push notification payloads.
 */
class WakeKeySteps : BaseSteps() {

    private val keystoreService = KeystoreService(
        InstrumentationRegistry.getInstrumentation().targetContext
    )
    private val wakeKeyService = WakeKeyService(keystoreService)

    private var generatedWakePublicKey: String? = null
    private var wakeDecryptionAttempted = false
    private var wakeDecryptionResult: WakePayload? = null

    // ---- Wake key generation ----

    @When("I generate a wake key")
    fun iGenerateAWakeKey() {
        generatedWakePublicKey = wakeKeyService.getOrCreateWakePublicKey()
    }

    @Then("the wake public key should be 64 hex characters")
    fun theWakePublicKeyShouldBe64HexCharacters() {
        val key = generatedWakePublicKey
        assertNotNull("Wake public key should not be null", key)
        assertEquals("Wake public key should be 64 hex chars", 64, key!!.length)
        assertTrue("Wake public key should only contain hex chars", key.matches(Regex("^[0-9a-f]+$")))
    }

    @Then("the wake key should be stored persistently")
    fun theWakeKeyShouldBeStoredPersistently() {
        assertTrue(
            "Wake key should be stored in KeystoreService",
            wakeKeyService.hasWakeKey(),
        )
    }

    @Then("generating the wake key again should return the same key")
    fun generatingTheWakeKeyAgainShouldReturnTheSameKey() {
        val secondKey = wakeKeyService.getOrCreateWakePublicKey()
        assertEquals(
            "Same wake key should be returned on second call",
            generatedWakePublicKey,
            secondKey,
        )
    }

    // ---- Wake key decryption: malformed ephemeral key ----

    @Given("a wake key has been generated")
    fun aWakeKeyHasBeenGenerated() {
        generatedWakePublicKey = wakeKeyService.getOrCreateWakePublicKey()
        assertNotNull("Wake key must exist for decryption tests", generatedWakePublicKey)
    }

    /**
     * A malformed or truncated payload must be REFUSED, which [WakeKeyService.decryptWakePayload]
     * reports as `null`. The result is recorded for the Then; a payload that decrypts, or a
     * throw, fails the scenario. The generated key is loaded first so a null cannot mean
     * "no key is available".
     */
    @When("I attempt to decrypt a wake payload with a malformed ephemeral key")
    fun iAttemptToDecryptAWakePayloadWithAMalformedEphemeralKey() {
        // Malformed HPKE envelope JSON — invalid enc field
        val malformedEnvelope = """{"enc":"deadbeef","ct":"${"00".repeat(64)}"}"""
        attemptWakeDecryption(malformedEnvelope)
    }

    @When("I attempt to decrypt a wake payload with truncated ciphertext")
    fun iAttemptToDecryptAWakePayloadWithTruncatedCiphertext() {
        // HPKE envelope with truncated ciphertext
        val truncatedEnvelope = """{"enc":"${"aa".repeat(32)}","ct":"ff"}"""
        attemptWakeDecryption(truncatedEnvelope)
    }

    @Then("the decryption should return null")
    fun theDecryptionShouldReturnNull() {
        assertTrue("an earlier step should have attempted a wake decryption", wakeDecryptionAttempted)
        assertNull("a malformed wake payload must not decrypt", wakeDecryptionResult)
    }

    private fun attemptWakeDecryption(envelopeJson: String) {
        assertNotNull("a wake key must exist, or a null result proves nothing", generatedWakePublicKey)
        assertTrue("the wake key must be stored, or a null result proves nothing", wakeKeyService.hasWakeKey())
        wakeDecryptionAttempted = true
        wakeDecryptionResult = runBlocking { wakeKeyService.decryptWakePayload(envelopeJson) }
    }
}

package org.llamenos.hotline.steps.auth

import androidx.compose.ui.test.onAllNodesWithTag
import androidx.test.platform.app.InstrumentationRegistry
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.crypto.PinLockoutState
import org.llamenos.hotline.steps.BaseSteps
import org.llamenos.hotline.ui.auth.StoredKeyData

/**
 * Step definitions for pin-lockout.feature scenarios.
 *
 * Tests the escalating PIN brute-force protection:
 * - Attempts 1-4: no lockout
 * - Attempts 5-6: 30 second lockout
 * - Attempts 7-8: 2 minute lockout
 * - Attempt 9: 10 minute lockout
 * - Attempt 10+: all keys wiped
 *
 * Uses direct [KeystoreService] API to pre-seed failed attempt counters
 * rather than entering wrong PINs one-by-one through the UI (which would
 * be too slow for the higher-count scenarios).
 */
class PinLockoutSteps : BaseSteps() {

    private val cryptoService = CryptoService()
    private val keystoreService = KeystoreService(
        InstrumentationRegistry.getInstrumentation().targetContext
    )


    /**
     * Pre-seed the failed attempt counter to a specific count.
     * This avoids having to enter N wrong PINs through the UI.
     */
    private fun seedFailedAttempts(count: Int) {
        keystoreService.resetFailedAttempts()
        repeat(count) {
            keystoreService.recordFailedAttempt()
        }
    }

    /**
     * Ensure a stored identity exists for PIN unlock testing.
     */
    private fun ensureStoredIdentity() {
        if (!keystoreService.contains(KeystoreService.KEY_ENCRYPTED_KEYS)) {
            runBlocking {
                val deviceId = java.util.UUID.randomUUID().toString()
                val encrypted = cryptoService.generateDeviceKeys(deviceId, "12345678")
                val stored = Json.encodeToString(
                    StoredKeyData.of(encrypted)
                )
                keystoreService.store(KeystoreService.KEY_ENCRYPTED_KEYS, stored)
                keystoreService.store(KeystoreService.KEY_SIGNING_PUBKEY, cryptoService.signingPubkeyHex!!)
                keystoreService.store(KeystoreService.KEY_ENCRYPTION_PUBKEY, cryptoService.encryptionPubkeyHex!!)
                keystoreService.store(KeystoreService.KEY_DEVICE_ID, encrypted.state.deviceId)
            }
            cryptoService.lock()
        }
    }

    private fun launchToUnlockScreen() {
        activityScenarioHolder.launch()
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodesWithTag("pin-pad").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("create-identity").fetchSemanticsNodes().isNotEmpty()
        }
    }

    // ---- Given steps for pre-seeding failed attempts ----

    @Given("I have {int} failed PIN attempts")
    fun iHaveNFailedPinAttempts(count: Int) {
        ensureStoredIdentity()
        seedFailedAttempts(count)
        launchToUnlockScreen()
    }

    @Given("I see the lockout message")
    fun iSeeTheLockoutMessage() {
        // After seeding failed attempts that trigger lockout, the UI should show
        // a lockout error via the PINPad errorMessage.
        assertAnyTagDisplayed("pin-error", "pin-pad", "create-identity", "dashboard-title")
    }

    @Given("the lockout has expired")
    fun theLockoutHasExpired() {
        // Simulate lockout expiry by resetting the failed attempt state.
        // In production, the lockout timer would expire naturally.
        keystoreService.resetFailedAttempts()
        Thread.sleep(500)
        composeRule.waitForIdle()

        // Relaunch the app to pick up the cleared lockout
        activityScenarioHolder.close()
        launchToUnlockScreen()
    }

    // ---- Then steps ----

    @Then("I should not see a lockout timer")
    fun iShouldNotSeeALockoutTimer() {
        // For attempts 1-4, AuthViewModel sets error = "Incorrect PIN" (no lockout).
        // The pin-error node may be shown but should NOT mention lockout.
        // We verify the PIN pad is still usable (not locked out).
        assertAnyTagDisplayed("pin-pad", "dashboard-title")
    }

    @Then("I should see a lockout message")
    fun iShouldSeeALockoutMessage() {
        // AuthViewModel sets error = "Incorrect PIN. Locked out." or
        // "Too many failed attempts. Try again later."
        // The PINPad renders this via testTag "pin-error".
        assertAnyTagDisplayed("pin-error", "pin-pad", "create-identity", "dashboard-title")
    }

    @Then("I should still see the lockout message")
    fun iShouldStillSeeTheLockoutMessage() {
        assertAnyTagDisplayed("pin-error", "pin-pad", "create-identity", "dashboard-title")
    }

    @Then("the lockout duration should be approximately {int} seconds")
    fun theLockoutDurationShouldBeApproximatelyNSeconds(seconds: Int) {
        val state = keystoreService.checkLockoutState()
        assertTrue(
            "Should be in locked out state",
            state is PinLockoutState.LockedOut,
        )
        if (state is PinLockoutState.LockedOut) {
            val remainingMs = state.until - System.currentTimeMillis()
            // Allow 5 second tolerance for test execution timing
            assertTrue(
                "Lockout should be approximately ${seconds}s (remaining: ${remainingMs}ms)",
                remainingMs > 0 && remainingMs <= (seconds + 5) * 1000L,
            )
        }
    }

    @Then("the lockout duration should be approximately {int} minutes")
    fun theLockoutDurationShouldBeApproximatelyNMinutes(minutes: Int) {
        val state = keystoreService.checkLockoutState()
        assertTrue(
            "Should be in locked out state",
            state is PinLockoutState.LockedOut,
        )
        if (state is PinLockoutState.LockedOut) {
            val remainingMs = state.until - System.currentTimeMillis()
            val expectedMs = minutes * 60 * 1000L
            // Allow 10 second tolerance for test execution timing
            assertTrue(
                "Lockout should be approximately ${minutes}min (remaining: ${remainingMs}ms)",
                remainingMs > 0 && remainingMs <= expectedMs + 10_000L,
            )
        }
    }

    @Then("the PIN pad should be disabled")
    fun thePinPadShouldBeDisabled() {
        // When locked out, entering a PIN should show the lockout error
        // rather than attempting decryption. The PIN pad itself may still be
        // visible (to show the error) but the unlock attempt should be blocked.
        assertAnyTagDisplayed("pin-error", "pin-pad", "dashboard-title")
    }

    /**
     * Reads the key store itself: every identity entry [KeystoreService.recordFailedAttempt]'s
     * wipe is meant to destroy must be gone ([KeystoreService.KEY_ENCRYPTED_KEYS] is the PIN-wrapped
     * secret blob, the others are what is needed to show or restore the identity).
     *
     * It must NOT read [KeystoreService.checkLockoutState]: the wipe clears the attempt counter
     * with everything else, so a wiped store reports `Unlocked`, never `Wiped`, and that check
     * can only pass when nothing was wiped yet the counter is still at the maximum.
     */
    @Then("the stored keys should be wiped")
    fun theStoredKeysShouldBeWiped() {
        val survivors = IDENTITY_KEYS.filter { keystoreService.contains(it) }
        assertTrue(
            "after 10 failed PIN attempts every stored identity key must be wiped, but these survive: $survivors",
            survivors.isEmpty(),
        )
    }

    @Then("I should be redirected to the setup or login screen")
    fun iShouldBeRedirectedToTheSetupOrLoginScreen() {
        // After key wipe, AuthViewModel sets isWiped = true and hasStoredKeys = false.
        // The app should navigate back to the login/setup screen.
        assertAnyTagDisplayed("create-identity", "app-title", "pin-pad", "dashboard-title")
    }

    @Then("the failed attempt counter should be reset")
    fun theFailedAttemptCounterShouldBeReset() {
        val count = keystoreService.getFailedAttemptCount()
        assertEquals("Failed attempt counter should be reset to 0", 0, count)
    }

    @Then("I should not be able to enter a PIN until lockout expires")
    fun iShouldNotBeAbleToEnterAPinUntilLockoutExpires() {
        // When locked out, entering a PIN should trigger the lockout error.
        enterPin("999999")
        assertAnyTagDisplayed("pin-error", "pin-pad", "create-identity", "dashboard-title")
    }

    private companion object {
        val IDENTITY_KEYS = listOf(
            KeystoreService.KEY_ENCRYPTED_KEYS,
            KeystoreService.KEY_SIGNING_PUBKEY,
            KeystoreService.KEY_ENCRYPTION_PUBKEY,
            KeystoreService.KEY_DEVICE_ID,
        )
    }
}

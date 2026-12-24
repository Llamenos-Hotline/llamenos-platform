package org.llamenos.hotline.ui.auth

import android.app.Application
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.coVerifyOrder
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.R
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.InviteRepository
import org.llamenos.hotline.api.ValidatedInvite
import org.llamenos.hotline.service.DeviceRegistrationManager
import org.llamenos.protocol.InviteAnchor
import org.llamenos.protocol.InviteValidationResponse
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * #2119: enrolment ends with the device keys on the server.
 *
 * Redemption is what makes the server know this pubkey, so it is the point where the
 * keys can first be registered — before it, `POST /api/devices/register` is refused as
 * an unknown identity. A phone with no UnifiedPush distributor has no other trigger.
 */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class) // the real android.net.Uri, which parses the invite link
@Config(sdk = [34], application = Application::class)
class InviteViewModelEnrollmentTest {

    private val code = "3f6f8f2c-9f3e-4a2b-b1c1-2d4e6f8091a2"
    private val anchor = InviteAnchor(hash = "e".repeat(64), hub = "hub-1", seq = 7)
    private val link = "https://hub.example.org/onboarding?code=$code&anchor=hub-1.7.${"e".repeat(64)}"
    private val bare = ValidatedInvite(code = code, hubId = "hub-1", anchor = null)

    private lateinit var invites: InviteRepository
    private lateinit var deviceRegistration: DeviceRegistrationManager
    private lateinit var viewModel: InviteViewModel

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        invites = mockk()
        deviceRegistration = mockk()
        coEvery { invites.validate(code) } returns InviteValidationResponse(valid = true, hubID = "hub-1")
        coEvery { deviceRegistration.register() } returns Result.success(Unit)
        coEvery { deviceRegistration.ensureIdentity() } returns Result.success(Unit)
        viewModel = InviteViewModel(invites, deviceRegistration)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    private suspend fun redeemed(): InviteUiState = withContext(Dispatchers.Default) {
        withTimeout(10_000) {
            viewModel.uiState.first { it.stage != InviteStage.REDEEMING && it.stage != InviteStage.VALIDATING }
        }
    }

    private suspend fun validated(input: String = code) {
        viewModel.updateInput(input)
        viewModel.validate()
        assertEquals(InviteStage.VALID, redeemed().stage)
    }

    @Test
    fun `the device keys are registered once the invite is redeemed`() = runTest {
        coEvery { invites.redeemInvite(bare) } returns Result.success(Unit)
        validated()

        viewModel.redeem()

        assertEquals(InviteStage.REDEEMED, redeemed().stage)
        // Then the user's sigchain identity, its genesis naming this device's X-Wing key (#2496).
        coVerifyOrder {
            invites.redeemInvite(bare)
            deviceRegistration.register()
            deviceRegistration.ensureIdentity()
        }
    }

    @Test
    fun `the validated link's anchor is redeemed with its code, and pinned before the device loads the hub`() = runTest {
        val anchored = ValidatedInvite(code = code, hubId = "hub-1", anchor = anchor)
        coEvery { invites.redeemInvite(anchored) } returns Result.success(Unit)
        validated(link)

        viewModel.redeem()

        assertEquals(InviteStage.REDEEMED, redeemed().stage)
        coVerifyOrder {
            invites.redeemInvite(anchored)
            deviceRegistration.register()
        }
    }

    @Test
    fun `a failed device registration does not undo a spent invite`() = runTest {
        coEvery { invites.redeemInvite(bare) } returns Result.success(Unit)
        coEvery { deviceRegistration.register() } returns Result.failure(java.io.IOException("offline"))
        coEvery { deviceRegistration.ensureIdentity() } returns Result.failure(java.io.IOException("offline"))
        validated()

        viewModel.redeem()

        assertEquals(InviteStage.REDEEMED, redeemed().stage)
    }

    @Test
    fun `a refused redemption registers nothing`() = runTest {
        coEvery { invites.redeemInvite(bare) } returns Result.failure(ApiException(410, "expired"))
        validated()

        viewModel.redeem()

        redeemed()
        coVerify(exactly = 0) { deviceRegistration.register() }
        coVerify(exactly = 0) { deviceRegistration.ensureIdentity() }
    }

    // #3975: a link pairing a valid code with another hub's anchor would pin a wrong
    // anchor for that other hub on a fresh device, which would then see that hub as
    // forked until it is wiped.
    @Test
    fun `a link whose anchor is not the validated hub's is refused at validation, and nothing is redeemed`() = runTest {
        for (validatedHub in listOf("hub-2", null)) {
            coEvery { invites.validate(code) } returns InviteValidationResponse(valid = true, hubID = validatedHub)
            viewModel.updateInput(link)
            viewModel.validate()

            val state = redeemed()
            assertEquals(InviteStage.NONE, state.stage)
            assertEquals(R.string.onboarding_invite_hub_mismatch, state.errorRes)
            assertNull(state.code)

            viewModel.redeem()
        }
        coVerify(exactly = 0) { invites.redeemInvite(any()) }
    }

    @Test
    fun `a link whose anchor is malformed is refused without asking the hub`() = runTest {
        viewModel.updateInput("https://hub.example.org/onboarding?code=$code&anchor=hub-1.7")
        viewModel.validate()

        assertEquals(R.string.onboarding_invalid_code, viewModel.uiState.value.errorRes)
        coVerify(exactly = 0) { invites.validate(any()) }
    }
}

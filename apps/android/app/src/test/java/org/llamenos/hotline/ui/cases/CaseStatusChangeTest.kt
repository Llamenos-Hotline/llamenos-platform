package org.llamenos.hotline.ui.cases

import android.app.Application
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.core.CasePurpose
import org.llamenos.hotline.MountedRoutes
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedRoutes.Route
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.api.SessionState
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.EncryptedCase
import org.llamenos.hotline.ui.theme.LlamenosTheme
import org.llamenos.protocol.RecipientEnvelope
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

internal class CaseStatusChangeTestApp : Application()

/**
 * Changing a case's status from the detail screen: the volunteer must be able to tell, from the
 * screen, whether the change took (#3684).
 *
 * The status lives in the sealed summary, so changing it is a re-seal and a PATCH, and either can
 * fail: the reader lookup, the admin set, the write itself. When one does the pill keeps the old
 * status, which is the honest answer — and the reason has to be on the screen. The action error
 * was drawn below a tab that fills the screen, so it had no room and nothing said why the pill
 * did not move (the device scenario that caught this saw the pill stay `Reported` with no error
 * while its host's database was refusing writes).
 *
 * The real [CaseDetailScreen] and [CaseManagementViewModel] run against a fake server that
 * answers only the routes the worker mounts; the crypto crate is the one stand-in.
 */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = CaseStatusChangeTestApp::class)
class CaseStatusChangeTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val hub = "hub-a"
    private val recordId = "rec-1"
    private val me = "aa".repeat(32)
    private val admin = "bb".repeat(32)

    private val reported = """{"label":"Reported","value":"reported","order":0,"isDefault":true}"""
    private val confirmed = """{"label":"Confirmed","value":"confirmed","order":1}"""

    private fun envelope() = """{"ct":"c0","enc":"e0","pubkey":"$me"}"""

    private fun record(summary: String) = """
        {"id":"$recordId","hubId":"$hub","entityTypeId":"arrest_case","caseNumber":"AC-1",
         "assignedTo":["$me"],"blindIndexes":{},"contactCount":0,"fileCount":0,"interactionCount":0,
         "reportCount":0,"eventIds":[],"reportIds":[],"createdAt":"2026-01-01T00:00:00.000Z",
         "createdBy":"$me","updatedAt":"2026-01-01T00:00:00.000Z",
         "encryptedSummary":"$summary","summaryEnvelopes":[${envelope()}]}
    """.trimIndent()

    private lateinit var routes: MountedRoutes
    private lateinit var server: MountedServer
    private lateinit var crypto: CryptoService

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        crypto = mockk(relaxed = true)
        every { crypto.encryptionPubkeyHex } returns me
        every { crypto.signingPubkeyHex } returns me
        // The summary a record opens to is named by its ciphertext, so the old and the re-sealed
        // one can be told apart.
        coEvery { crypto.openCase(CasePurpose.SUMMARY, "old", any()) } returns
            """{"title":"Arrest","status":"reported"}"""
        coEvery { crypto.openCase(CasePurpose.SUMMARY, "new", any()) } returns
            """{"title":"Arrest","status":"confirmed"}"""
        coEvery { crypto.sealCase(CasePurpose.SUMMARY, any(), any()) } returns
            EncryptedCase("new", listOf(RecipientEnvelope(ct = "c1", enc = "e1", pubkey = me)))
        coEvery { crypto.sealCase(CasePurpose.COMMENT, any(), any()) } returns
            EncryptedCase("change", listOf(RecipientEnvelope(ct = "c2", enc = "e2", pubkey = me)))
    }

    @After
    fun tearDown() {
        server.shutdown()
        Dispatchers.resetMain()
    }

    private fun mount(patch: (MountedRoutes.Call) -> okhttp3.mockwebserver.MockResponse) {
        routes = MountedRoutes(
            Route("GET", "/api/hubs/:hubId/settings/cms/entity-types") {
                json(
                    """{"entityTypes":[{"id":"arrest_case","name":"arrest_case","label":"Arrest case",
                    "defaultStatus":"reported","statuses":[$reported,$confirmed]}]}""",
                )
            },
            Route("GET", "/api/hubs/:hubId/records") { json("""{"records":[${record("old")}],"total":1}""") },
            Route("GET", "/api/hubs/:hubId/records/:id") { json(record("old")) },
            Route("GET", "/api/hubs/:hubId/records/:id/interactions") { json("""{"interactions":[]}""") },
            Route("GET", "/api/hubs/:hubId/records/:id/contacts") { json("""{"contacts":[]}""") },
            Route("GET", "/api/hubs/:hubId/records/:id/evidence") { json("""{"evidence":[],"total":0}""") },
            Route("GET", "/api/hubs/:hubId/records/:id/envelope-recipients") {
                json("""{"summary":["$me"],"fields":["$me"],"pii":["$me"]}""")
            },
            Route("PATCH", "/api/hubs/:hubId/records/:id", patch),
        )
        server = MountedServer(routes, hub)
    }

    private fun viewModel(): CaseManagementViewModel {
        val session = mockk<SessionState>(relaxed = true)
        coEvery { session.adminReaders(any(), any()) } returns listOf(admin)
        return CaseManagementViewModel(server.apiService, crypto, session, server.activeHubState)
    }

    private fun openDetailAndChooseConfirmed(vm: CaseManagementViewModel) {
        composeRule.setContent {
            LlamenosTheme { CaseDetailScreen(viewModel = vm, recordId = recordId, onNavigateBack = {}) }
        }
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("case-status-pill").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("status-option-confirmed").performClick()
        composeRule.waitForIdle()
    }

    @Test
    fun `a status change the server refuses says so on the screen and leaves the pill on the old status`() {
        mount { json("""{"error":"Internal Server Error"}""", code = 500) }
        val vm = viewModel()

        openDetailAndChooseConfirmed(vm)

        assertEquals(listOf("PATCH /api/hubs/hub-a/records/rec-1"), routes.seen().filter { it.startsWith("PATCH") })
        assertNotNull("the failure is recorded", vm.uiState.value.actionError)
        // The volunteer reads it: it is on the screen, not merely in the state.
        composeRule.onNodeWithTag("case-detail-action-error").assertIsDisplayed()
        assertEquals("reported", vm.uiState.value.decryptedSummary?.status)
    }

    @Test
    fun `a status change the server accepts moves the pill to the new status`() {
        mount { json(record("new")) }
        val vm = viewModel()

        openDetailAndChooseConfirmed(vm)

        assertTrue(vm.uiState.value.actionError == null)
        assertEquals("confirmed", vm.uiState.value.decryptedSummary?.status)
    }
}

package org.llamenos.hotline.ui.cases

import android.app.Application
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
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
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.MountedRoutes
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedRoutes.Route
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.api.SessionState
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.model.InteractionType
import org.llamenos.hotline.ui.theme.LlamenosTheme
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

internal class CaseTimelineTestApp : Application()

/**
 * The timeline of a case made from a report (#4324). The server writes a `report_conversion`
 * entry for it; a type the generated enum does not know fails the whole list, so the entry has to
 * decode, and it has to be named on the screen.
 */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = CaseTimelineTestApp::class)
class CaseTimelineTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val hub = "hub-a"
    private val recordId = "rec-1"
    private val me = "aa".repeat(32)

    private lateinit var server: MountedServer

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
    }

    @After
    fun tearDown() {
        server.shutdown()
        Dispatchers.resetMain()
    }

    private fun viewModel(timeline: String): CaseManagementViewModel {
        val record = """
            {"id":"$recordId","hubId":"$hub","entityTypeId":"arrest_case","caseNumber":"AC-1",
             "assignedTo":["$me"],"blindIndexes":{},"contactCount":0,"fileCount":0,"interactionCount":1,
             "reportCount":1,"eventIds":[],"reportIds":["report-1"],"createdAt":"2026-01-01T00:00:00.000Z",
             "createdBy":"$me","updatedAt":"2026-01-01T00:00:00.000Z",
             "encryptedSummary":"s","summaryEnvelopes":[{"ct":"c0","enc":"e0","pubkey":"$me"}]}
        """.trimIndent()
        val routes = MountedRoutes(
            Route("GET", "/api/hubs/:hubId/settings/cms/entity-types") {
                json(
                    """{"entityTypes":[{"id":"arrest_case","name":"arrest_case","label":"Arrest case",
                    "defaultStatus":"reported","statuses":[{"label":"Reported","value":"reported","order":0}]}]}""",
                )
            },
            Route("GET", "/api/hubs/:hubId/records") { json("""{"records":[$record],"total":1}""") },
            Route("GET", "/api/hubs/:hubId/records/:id") { json(record) },
            Route("GET", "/api/hubs/:hubId/records/:id/interactions") { json(timeline) },
            Route("GET", "/api/hubs/:hubId/records/:id/contacts") { json("""{"contacts":[]}""") },
            Route("GET", "/api/hubs/:hubId/records/:id/evidence") { json("""{"evidence":[],"total":0}""") },
        )
        server = MountedServer(routes, hub)
        val crypto = mockk<CryptoService>(relaxed = true)
        every { crypto.encryptionPubkeyHex } returns me
        every { crypto.signingPubkeyHex } returns me
        coEvery { crypto.openCase(any(), any(), any()) } returns """{"title":"Arrest","status":"reported"}"""
        return CaseManagementViewModel(server.apiService, crypto, mockk<SessionState>(relaxed = true), server.activeHubState)
    }

    @Test
    fun `the timeline of a case made from a report names the conversion`() {
        val vm = viewModel(
            """{"interactions":[{"id":"int-1","caseId":"$recordId","interactionType":"report_conversion",
            "sourceId":"report-1","authorPubkey":"$me","interactionTypeHash":"report_conversion:report-1",
            "createdAt":"2026-01-01T00:00:00.000Z"}],"total":1,"page":1,"limit":50,"hasMore":false}""",
        )

        composeRule.setContent {
            LlamenosTheme { CaseDetailScreen(viewModel = vm, recordId = recordId, onNavigateBack = {}) }
        }
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("case-tab-timeline").performClick()
        composeRule.waitForIdle()

        composeRule.onNodeWithText("Converted from report").assertIsDisplayed()
    }

    @Test
    fun `every timeline entry type has a label of its own`() {
        server = MountedServer(MountedRoutes(), hub)

        val labels = InteractionType.entries.map { it.labelRes }

        assertEquals(InteractionType.entries.size, labels.toSet().size)
    }
}

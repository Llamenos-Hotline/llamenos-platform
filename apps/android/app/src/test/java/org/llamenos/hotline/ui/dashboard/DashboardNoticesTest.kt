package org.llamenos.hotline.ui.dashboard

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.unit.dp
import io.mockk.every
import io.mockk.mockk
import io.mockk.verify
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.screenshots.ScreenshotTestApp
import org.llamenos.hotline.ui.notes.NotesUiState
import org.llamenos.hotline.ui.notes.NotesViewModel
import org.llamenos.hotline.ui.theme.LlamenosTheme
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Notices drawn in the dashboard's `banners` slot leave the screen around them alone
 * (#4025). MainScreen draws the hub notices there on the dashboard tab. Each one appears
 * only when a network answer lands, so it can arrive after the screen is drawn and grow
 * (#4015 adds a key fingerprint to the pending one).
 *
 * The screen is CI's emulator (320x640dp). With the same notices in a column above this
 * screen, the M1 probe's pull never fired a refresh, and a Lock tap missed its button.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = ScreenshotTestApp::class, qualifiers = "w320dp-h640dp-mdpi")
class DashboardNoticesTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val dashboardViewModel = mockk<DashboardViewModel>(relaxed = true).also {
        every { it.uiState } returns MutableStateFlow(DashboardUiState())
    }
    private val notesViewModel = mockk<NotesViewModel>(relaxed = true).also {
        every { it.uiState } returns MutableStateFlow(NotesUiState())
    }

    /** As tall as the waiting-for-admin and pending notices are together with a fingerprint. */
    @Composable
    private fun TallNotice() {
        Box(Modifier.fillMaxWidth().height(320.dp).testTag("tall-notice"))
    }

    private fun setDashboard(onRefresh: () -> Unit = {}, banners: @Composable () -> Unit) {
        composeRule.setContent {
            LlamenosTheme {
                DashboardScreen(
                    viewModel = dashboardViewModel,
                    notesViewModel = notesViewModel,
                    onLock = {},
                    onLogout = {},
                    onNavigateToNotes = {},
                    onNavigateToNoteCreate = { _, _ -> },
                    onNavigateToNoteDetail = {},
                    onNavigateToCallHistory = {},
                    onNavigateToReports = {},
                    onNavigateToContacts = {},
                    onNavigateToCases = {},
                    onNavigateToBlasts = {},
                    onNavigateToHelp = {},
                    onRefresh = onRefresh,
                    banners = banners,
                )
            }
        }
    }

    @Test
    fun `the M1 probe's pull refreshes with a tall notice on a small screen`() {
        var hubSelectionRefreshed = 0
        setDashboard(onRefresh = { hubSelectionRefreshed++ }) { TallNotice() }

        // The probe's own gesture (M1CapabilityProbe.pullToRefreshDashboard): 20% to 80% of the
        // pull-to-refresh area's height, starting with the page at its top.
        composeRule.onNodeWithTag("dashboard-pull-refresh").performTouchInput {
            swipe(Offset(centerX, height * 0.2f), Offset(centerX, height * 0.8f), durationMillis = 600)
        }
        composeRule.waitForIdle()

        assertEquals("the pull must reach the hub selection", 1, hubSelectionRefreshed)
        verify(exactly = 1) { dashboardViewModel.refresh() }
    }

    @Test
    fun `a notice arriving late leaves the Lock button where it was`() {
        var noticeShown by mutableStateOf(false)
        setDashboard { if (noticeShown) TallNotice() }
        val before = composeRule.onNodeWithTag("lock-button").fetchSemanticsNode().boundsInRoot

        noticeShown = true
        composeRule.waitForIdle()

        composeRule.onNodeWithTag("tall-notice").fetchSemanticsNode()
        assertEquals(before, composeRule.onNodeWithTag("lock-button").fetchSemanticsNode().boundsInRoot)
    }
}

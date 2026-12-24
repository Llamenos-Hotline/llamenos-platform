package org.llamenos.hotline.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.screenshots.ScreenshotTestApp
import org.llamenos.hotline.ui.shifts.ShiftsScreen
import org.llamenos.hotline.ui.shifts.ShiftsUiState
import org.llamenos.hotline.ui.shifts.ShiftsViewModel
import org.llamenos.hotline.ui.theme.LlamenosTheme
import org.llamenos.protocol.Shift
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * The hub notices above a tab leave the tab its own content (#3971). MainScreen draws them
 * through [NoticesAboveTab] on every tab but the dashboard.
 *
 * The screen is CI's emulator (320x640dp). With the notices stacked above the Shifts tab
 * and no bound, the M1 probe's volunteer saw the clock card and a day header, and no shift:
 * #3971 had made the pending notice taller by adding the member's key fingerprint.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = ScreenshotTestApp::class, qualifiers = "w320dp-h640dp-mdpi")
class TabNoticesTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val shift = Shift(
        createdAt = "2026-12-23T00:00:00Z",
        days = listOf(0.0),
        encryptedName = "Probe shift",
        endTime = "17:00",
        id = "seeded-shift",
        startTime = "09:00",
        userPubkeys = listOf("a".repeat(64)),
    )

    private val shiftsViewModel = mockk<ShiftsViewModel>(relaxed = true).also {
        every { it.uiState } returns MutableStateFlow(ShiftsUiState(shifts = listOf(shift)))
    }

    /** MainScreen's layout: the notices and the tab, above an 80dp navigation bar. */
    private fun setShiftsTab(noticeHeight: Dp) {
        composeRule.setContent {
            LlamenosTheme {
                Column(Modifier.fillMaxSize()) {
                    Box(Modifier.weight(1f).testTag("tab-area")) {
                        NoticesAboveTab(
                            notices = { Box(Modifier.fillMaxWidth().height(noticeHeight).testTag("notice")) },
                        ) {
                            ShiftsScreen(viewModel = shiftsViewModel)
                        }
                    }
                    Spacer(Modifier.height(80.dp))
                }
            }
        }
        composeRule.waitForIdle()
    }

    @Test
    fun `the seeded shift is drawn below notices taller than the screen`() {
        // Two pending hubs and the waiting-for-keys notice, each pending notice with its
        // fingerprint: more than the whole tab.
        setShiftsTab(noticeHeight = 600.dp)

        // The M1 probe reads the shift card without scrolling the list.
        composeRule.onNodeWithTag("shift-card-${shift.id}").assertExists()

        val area = composeRule.onNodeWithTag("tab-area").getUnclippedBoundsInRoot().height
        val notices = composeRule.onNodeWithTag("tab-hub-notices").getUnclippedBoundsInRoot().height
        assertTrue("notices took $notices of $area", notices <= area * TAB_NOTICES_MAX_SHARE + 1.dp)

        // Every notice can still be read, by scrolling inside its share.
        composeRule.onNodeWithTag("notice").performScrollTo()
    }

    @Test
    fun `a short notice takes only its own height`() {
        setShiftsTab(noticeHeight = 60.dp)

        composeRule.onNodeWithTag("tab-hub-notices").assertHeightIsEqualTo(60.dp)
        composeRule.onNodeWithTag("shift-card-${shift.id}").assertExists()
    }
}

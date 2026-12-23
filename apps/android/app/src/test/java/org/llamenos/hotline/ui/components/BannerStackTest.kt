package org.llamenos.hotline.ui.components

import android.app.Application
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

internal class BannerStackTestApp : Application()

/**
 * A banner appearing above a tab must not move the content under the user's finger (#2961:
 * the group-keys banner appears after a hub switch). Each test scrolls a row into the middle
 * of the screen, raises a banner, and checks the row is where it was.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = BannerStackTestApp::class)
class BannerStackTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val bannerShown = mutableStateOf(false)

    private fun setContent(screen: @Composable () -> Unit) {
        composeRule.setContent {
            Column(Modifier.fillMaxSize()) {
                BannerStack(banners = {
                    if (bannerShown.value) Text("banner", Modifier.fillMaxWidth().height(96.dp).testTag("banner"))
                }) {
                    screen()
                }
            }
        }
    }

    private fun rowTop(tag: String) = composeRule.onNodeWithTag(tag).getBoundsInRoot().top

    @Test
    fun aLazyListHoldsStillWhenABannerAppearsAndGoes() {
        lateinit var state: LazyListState
        setContent {
            state = rememberLazyListState()
            HoldScrollAcrossBanners(state)
            LazyColumn(state = state, modifier = Modifier.fillMaxSize()) {
                items(100) { i -> Text("row $i", Modifier.fillMaxWidth().height(48.dp).testTag("row-$i")) }
            }
        }
        composeRule.runOnIdle { runBlocking { state.scrollToItem(20) } }
        composeRule.waitForIdle()
        val before = rowTop("row-22")

        bannerShown.value = true
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("banner").assertExists()
        assertEquals(before, rowTop("row-22"))

        bannerShown.value = false
        composeRule.waitForIdle()
        assertEquals(before, rowTop("row-22"))
    }

    @Test
    fun aScrollingColumnHoldsStillWhenABannerAppears() {
        setContent {
            val scroll = rememberScrollState(1000)
            HoldScrollAcrossBanners(scroll)
            Column(Modifier.fillMaxSize().verticalScroll(scroll)) {
                repeat(100) { i -> Text("row $i", Modifier.fillMaxWidth().height(48.dp).testTag("row-$i")) }
            }
        }
        composeRule.waitForIdle()
        val before = rowTop("row-25")

        bannerShown.value = true
        composeRule.waitForIdle()
        assertEquals(before, rowTop("row-25"))
    }

    /** The check above can fail: without the hold, the same banner moves the row. */
    @Test
    fun withoutTheHoldTheBannerMovesTheRow() {
        lateinit var state: LazyListState
        setContent {
            state = rememberLazyListState()
            LazyColumn(state = state, modifier = Modifier.fillMaxSize()) {
                items(100) { i -> Text("row $i", Modifier.fillMaxWidth().height(48.dp).testTag("row-$i")) }
            }
        }
        composeRule.runOnIdle { runBlocking { state.scrollToItem(20) } }
        composeRule.waitForIdle()
        val before = rowTop("row-22")

        bannerShown.value = true
        composeRule.waitForIdle()
        assertNotEquals(before, rowTop("row-22"))
    }
}

package org.llamenos.hotline.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import org.llamenos.hotline.ui.components.holdHeightWhilePressed

/**
 * The hub notices above a tab other than the dashboard, and the tab below them.
 *
 * The notices (chain, key and pending-access, one each per pending hub) grow with the
 * number of hubs and with what each one says: #3971 adds the member's key fingerprint to
 * the pending one. Stacked above the tab with no bound, they took the height of the tab's
 * own list. On CI's 320x640dp emulator, the Shifts tab then had room for the clock card and
 * one day header, and the volunteer's seeded shift was never drawn. So the notices get at
 * most [TAB_NOTICES_MAX_SHARE] of the height and scroll inside it. The tab keeps the rest.
 *
 * The notices are held at their height while a finger is down (#4065): one that lands
 * mid-tap would otherwise move the tab's controls out from under the finger.
 *
 * The dashboard does not use this: its notices scroll with the page (#4025).
 */
@Composable
internal fun NoticesAboveTab(
    notices: @Composable () -> Unit,
    modifier: Modifier = Modifier,
    tab: @Composable () -> Unit,
) {
    BoxWithConstraints(modifier = modifier.fillMaxSize()) {
        val noticesMax = maxHeight * TAB_NOTICES_MAX_SHARE
        Column(modifier = Modifier.fillMaxSize()) {
            Column(
                modifier = Modifier
                    // A notice landing while a finger is down waits for the finger to lift, so it
                    // cannot move the tab (Settings → Lock among it) under a tap (#4065).
                    .holdHeightWhilePressed()
                    .heightIn(max = noticesMax)
                    .verticalScroll(rememberScrollState())
                    .testTag("tab-hub-notices"),
            ) {
                notices()
            }
            Box(modifier = Modifier.weight(1f)) { tab() }
        }
    }
}

/** The most of a tab's height the hub notices above it may take. */
internal const val TAB_NOTICES_MAX_SHARE = 1f / 3f

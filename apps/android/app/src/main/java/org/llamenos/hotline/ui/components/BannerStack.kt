package org.llamenos.hotline.ui.components

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.IntState
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onSizeChanged

/** The height, in pixels, of the [BannerStack] the current screen sits under; null outside one. */
val LocalBannerStackHeight = compositionLocalOf<IntState?> { null }

/**
 * The shell's banners above a screen, laid out in the column the screen shares.
 *
 * A banner can appear at any moment — the group-keys banner does when the user switches to
 * a hub this device holds no keys in yet (#2961) — and a taller stack shrinks the screen
 * from the top, so every row in a list moves down under the user's finger. The stack's
 * height is published as [LocalBannerStackHeight] so a screen that scrolls can hold what
 * is on screen still with [HoldScrollAcrossBanners]: the banner then covers the top of the
 * content instead of pushing it, and that content stays reachable by scrolling.
 */
@Composable
fun ColumnScope.BannerStack(
    banners: @Composable ColumnScope.() -> Unit,
    content: @Composable () -> Unit,
) {
    val height = remember { mutableIntStateOf(0) }
    Column(modifier = Modifier.onSizeChanged { height.intValue = it.height }, content = banners)
    CompositionLocalProvider(LocalBannerStackHeight provides height, content = content)
}

/** Scrolls [state] by the [BannerStack]'s height change, so a banner does not move the list. */
@Composable
fun HoldScrollAcrossBanners(state: LazyListState) = HoldScrollAcrossBanners { state.dispatchRawDelta(it) }

/** Scrolls [state] by the [BannerStack]'s height change, so a banner does not move the content. */
@Composable
fun HoldScrollAcrossBanners(state: ScrollState) = HoldScrollAcrossBanners { state.dispatchRawDelta(it) }

@Composable
private fun HoldScrollAcrossBanners(scrollBy: (Float) -> Unit) {
    val height = LocalBannerStackHeight.current ?: return
    val scroll by rememberUpdatedState(scrollBy)
    LaunchedEffect(height) {
        // The height the screen first composed under is its starting point, not a change.
        var last = height.intValue
        snapshotFlow { height.intValue }.collect { next ->
            val delta = next - last
            last = next
            if (delta != 0) scroll(delta.toFloat())
        }
    }
}

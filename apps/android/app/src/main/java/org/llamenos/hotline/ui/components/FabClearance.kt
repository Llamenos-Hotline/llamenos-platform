package org.llamenos.hotline.ui.components

import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.ui.unit.dp

/**
 * Bottom content padding for a list that sits under a [androidx.compose.material3.FloatingActionButton].
 *
 * A FAB floats over the end of the list, so without room beneath the last item its trailing
 * actions (a delete or revoke icon) can only be scrolled up to the FAB's own position: the item
 * is reachable on screen but a tap on it lands on the FAB. 56dp button + 16dp margin + a gap.
 */
val FabClearance = 88.dp

/** The padding every FAB-fronted list uses: 16dp at the sides, 8dp at the top, [FabClearance] below. */
fun fabListContentPadding(): PaddingValues =
    PaddingValues(start = 16.dp, top = 8.dp, end = 16.dp, bottom = FabClearance)

package org.llamenos.hotline.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp

/**
 * A label that states something and does nothing.
 *
 * Use this, not a chip with an empty `onClick`: a chip is a button, with a touch target that
 * swallows a tap meant for the card it sits on (#3324 — a tap in the middle of a shift card
 * landed on its day chip and the shift never opened), and a screen reader announces it as one.
 */
@Composable
fun InfoBadge(
    text: String,
    modifier: Modifier = Modifier,
    textTag: String? = null,
) {
    Surface(
        modifier = modifier,
        shape = MaterialTheme.shapes.small,
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelSmall,
            modifier = Modifier
                .padding(horizontal = 8.dp, vertical = 4.dp)
                .then(if (textTag != null) Modifier.testTag(textTag) else Modifier),
        )
    }
}

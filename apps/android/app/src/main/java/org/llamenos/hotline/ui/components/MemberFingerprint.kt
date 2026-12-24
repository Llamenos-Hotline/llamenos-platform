package org.llamenos.hotline.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import org.llamenos.hotline.R

/**
 * A member's key fingerprint (#3971): six five-digit groups derived in the crate
 * ([org.llamenos.hotline.crypto.CryptoService.memberKeyFingerprint]). The admin's screen shows
 * it for the key about to be signed for and the member's device for its own key, and the
 * two people compare. `null` is a key the crate refused, said as such rather than left blank.
 */
@Composable
fun MemberFingerprint(fingerprint: String?, hint: String? = null, modifier: Modifier = Modifier) {
    if (fingerprint == null) {
        Text(
            stringResource(R.string.hub_chain_fingerprint_invalid),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.error,
            modifier = modifier.testTag("member-fingerprint-invalid"),
        )
        return
    }
    Column(modifier = modifier.testTag("member-fingerprint"), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(
            stringResource(R.string.hub_chain_fingerprint_label),
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Text(fingerprint, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodyMedium)
        if (hint != null) {
            Text(hint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

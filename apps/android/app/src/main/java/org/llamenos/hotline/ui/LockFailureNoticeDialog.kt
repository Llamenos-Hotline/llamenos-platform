package org.llamenos.hotline.ui

import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import org.llamenos.hotline.R

/**
 * Tells the user, on the launch after it happened, that the app closed itself because a lock
 * could not clear the device keys from memory (#4065, [org.llamenos.hotline.crypto.HardLock]).
 * A lock that fails is never shown as locked; it ends the process, and this says why.
 *
 * [consume] answers whether there is anything to say, once: it is read the first time this is
 * composed, and the answer survives a configuration change.
 */
@Composable
fun LockFailureNoticeDialog(consume: () -> Boolean) {
    var show by rememberSaveable { mutableStateOf(consume()) }
    if (show) {
        AlertDialog(
            onDismissRequest = { show = false },
            confirmButton = {
                TextButton(onClick = { show = false }, modifier = Modifier.testTag("lock-failed-notice-ok")) {
                    Text(stringResource(R.string.common_ok))
                }
            },
            text = { Text(stringResource(R.string.one_tap_lock_failed_closed)) },
            modifier = Modifier.testTag("lock-failed-notice"),
        )
    }
}

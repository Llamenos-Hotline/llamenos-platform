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
 * [isRecorded] is read the first time this is composed, and the answer survives a
 * configuration change. The record is cleared only when the user dismisses the notice
 * ([onDismiss]), never when it is read: a launch that ends before they have seen it must not
 * lose it.
 */
@Composable
fun LockFailureNoticeDialog(isRecorded: () -> Boolean, onDismiss: () -> Unit) {
    var show by rememberSaveable { mutableStateOf(isRecorded()) }
    if (show) {
        val dismiss = {
            show = false
            onDismiss()
        }
        AlertDialog(
            onDismissRequest = dismiss,
            confirmButton = {
                TextButton(onClick = dismiss, modifier = Modifier.testTag("lock-failed-notice-ok")) {
                    Text(stringResource(R.string.common_ok))
                }
            },
            text = { Text(stringResource(R.string.one_tap_lock_failed_closed)) },
            modifier = Modifier.testTag("lock-failed-notice"),
        )
    }
}

/**
 * Tells the user that a wipe, logout or identity reset did not reach the disk, so the
 * PIN-encrypted keys are still stored on this device (#4065,
 * [org.llamenos.hotline.crypto.KeystoreService.wipeIncomplete]). Shown over whatever screen
 * the app is on, until the user dismisses it.
 */
@Composable
fun KeyWipeIncompleteDialog(incomplete: Boolean, onDismiss: () -> Unit) {
    if (!incomplete) return
    AlertDialog(
        onDismissRequest = onDismiss,
        confirmButton = {
            TextButton(onClick = onDismiss, modifier = Modifier.testTag("wipe-incomplete-notice-ok")) {
                Text(stringResource(R.string.common_ok))
            }
        },
        text = { Text(stringResource(R.string.one_tap_wipe_incomplete)) },
        modifier = Modifier.testTag("wipe-incomplete-notice"),
    )
}

package org.llamenos.hotline.ui

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.platform.LocalContext
import org.llamenos.hotline.api.DeviceWipeCommand
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.service.OfflineQueue
import org.llamenos.hotline.telephony.SipRegistrar
import org.llamenos.hotline.ui.components.SensitiveClipboard

/**
 * Executes remote wipes for as long as it is composed.
 *
 * It collects [WebSocketService.deviceWipes], which carries only commands that
 * passed signature, target and freshness verification — never an ordinary relay
 * event. (#1093: this used to filter the hub-event flow with an erased
 * `filterIsInstance<AttributedHubEvent<DeviceWipe>>()`, which let every event
 * type through and crashed the app on the first `call:ring`.)
 *
 * @param onWiped called after local state is destroyed, with the wipe reason. Never called
 *   when the store's wipe did not reach the disk (#4065): the keys are still on the device,
 *   and [KeystoreService.wipeIncomplete] tells the user so instead of a wipe receipt.
 */
@Composable
fun DeviceWipeEffect(
    webSocketService: WebSocketService,
    keystoreService: KeystoreService,
    cryptoService: CryptoService,
    offlineQueue: OfflineQueue,
    sipRegistrar: SipRegistrar,
    onWiped: (reason: String) -> Unit,
) {
    val context = LocalContext.current
    LaunchedEffect(webSocketService) {
        webSocketService.deviceWipes.collect { command: DeviceWipeCommand ->
            // The relay goes first, as on logout: nothing it delivers after this point may
            // act for the identity being destroyed.
            webSocketService.disconnect()
            // Its SIP accounts and calls next, so the PBX stops ringing this device (#4295).
            sipRegistrar.signOut()
            if (wipeLocalState(context, keystoreService, cryptoService, offlineQueue)) onWiped(command.reason)
        }
    }
}

/** Destroys every local trace of the identity. Answers whether the store's wipe reached the disk. */
private fun wipeLocalState(
    context: Context,
    keystoreService: KeystoreService,
    cryptoService: CryptoService,
    offlineQueue: OfflineQueue,
): Boolean {
    // A note, key or invite the user copied must not outlive the wipe (#3169)
    SensitiveClipboard.of(context).clearHeld()
    // The writes this identity queued go before the store does: a queue left standing would
    // write itself back to disk on its next change and replay under the next identity (#3695).
    offlineQueue.clear()
    // Clear ALL encrypted storage and AndroidKeyStore keys. The rest runs even if it did not
    // reach the disk: each step still removes something.
    val wiped = keystoreService.wipeAll()
    // Clear transcription preferences (separate SharedPreferences instance)
    context.getSharedPreferences("transcription_prefs", Context.MODE_PRIVATE)
        .edit().clear().commit()
    // Clear app cache directory
    context.cacheDir.listFiles()?.forEach { it.deleteRecursively() }
    // Zeroize Rust crypto state: lock() zeroes the device keys, the server event keys and the
    // keyring. Last: a lock whose native clear fails ends the process (#4065), and everything
    // on disk must already be gone by then.
    cryptoService.lock()
    return wiped
}

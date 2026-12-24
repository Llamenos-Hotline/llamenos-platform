package org.llamenos.hotline.ui

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.platform.LocalContext
import org.llamenos.hotline.api.DeviceWipeCommand
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeystoreService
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
 * @param onWiped called after local state is destroyed, with the wipe reason
 */
@Composable
fun DeviceWipeEffect(
    webSocketService: WebSocketService,
    keystoreService: KeystoreService,
    cryptoService: CryptoService,
    onWiped: (reason: String) -> Unit,
) {
    val context = LocalContext.current
    LaunchedEffect(webSocketService) {
        webSocketService.deviceWipes.collect { command: DeviceWipeCommand ->
            // The relay goes first, as on logout: nothing it delivers after this point may
            // act for the identity being destroyed.
            webSocketService.disconnect()
            wipeLocalState(context, keystoreService, cryptoService)
            onWiped(command.reason)
        }
    }
}

private fun wipeLocalState(
    context: Context,
    keystoreService: KeystoreService,
    cryptoService: CryptoService,
) {
    // A note, key or invite the user copied must not outlive the wipe (#3169)
    SensitiveClipboard.of(context).clearHeld()
    // Clear ALL encrypted storage and AndroidKeyStore keys
    keystoreService.wipeAll()
    // Clear transcription preferences (separate SharedPreferences instance)
    context.getSharedPreferences("transcription_prefs", Context.MODE_PRIVATE)
        .edit().clear().commit()
    // Clear app cache directory
    context.cacheDir.listFiles()?.forEach { it.deleteRecursively() }
    // Zeroize Rust crypto state (server event keys; lock() zeroes device keys and the keyring).
    // Last: a lock whose native clear fails ends the process (#4065), and everything on disk
    // must already be gone by then.
    cryptoService.clearServerEventKeys()
    cryptoService.lock()
}

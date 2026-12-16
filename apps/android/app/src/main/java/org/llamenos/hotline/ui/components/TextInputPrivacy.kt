package org.llamenos.hotline.ui.components

import android.content.Context
import android.content.Intent
import android.provider.Settings
import android.view.inputmethod.InputMethodManager
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import org.llamenos.hotline.R
import org.llamenos.hotline.crypto.CacheKeys
import org.llamenos.hotline.crypto.KeyValueStore

/**
 * Warnings about text input that can leave the device (#3217, Android half of #3168).
 *
 * Two banners, both inline in the page rather than over it: neither is a dialog, neither takes
 * focus, neither blocks text entry, and TalkBack reads them in focus order like any other
 * content. Heading semantics give a screen-reader user a landmark to jump to; the buttons are
 * ordinary text buttons at the standard 48dp touch target, reachable by Switch Access.
 *
 *  - [FirstUnlockTextInputNotice]: once, on first unlock, that system voice typing and some
 *    keyboards send text off the device. Hosted by the dashboard, the screen unlock lands on,
 *    inside its scroll area (see `DashboardScreen`'s `banners`): a notice above a tab takes its
 *    height from that tab, and on a small screen leaves a list or a pull-to-refresh area too
 *    short to use.
 *  - [ImeWarning]: while the active keyboard is not on [ImeAllowlist], above every tab. Warns,
 *    never blocks: assistive input methods are how some volunteers type.
 */
@Composable
fun FirstUnlockTextInputNotice(store: KeyValueStore) {
    var noticeSeen by remember { mutableStateOf(store.contains(KEY_TEXT_INPUT_NOTICE_SEEN)) }
    if (noticeSeen) return
    TextInputPrivacyNotice(
        onDismiss = {
            store.store(KEY_TEXT_INPUT_NOTICE_SEEN, "true")
            noticeSeen = true
        },
    )
}

/** Marks the first-unlock notice as read, so it is never shown again on this device. */
const val KEY_TEXT_INPUT_NOTICE_SEEN = CacheKeys.TEXT_INPUT_NOTICE_SEEN

@Composable
internal fun TextInputPrivacyNotice(onDismiss: () -> Unit) {
    NoticeCard(
        title = stringResource(R.string.text_input_notice_title),
        message = stringResource(R.string.text_input_notice_android_message),
        actionLabel = stringResource(R.string.text_input_notice_dismiss),
        onAction = onDismiss,
        tag = "text-input-privacy-notice",
    )
}

@Composable
internal fun ImeWarning() {
    val context = LocalContext.current
    val keyboard = rememberActiveKeyboard(context)
    var dismissedFor by rememberSaveable { mutableStateOf<String?>(null) }
    val active = keyboard ?: return
    if (ImeAllowlist.isRecognized(active.id) || dismissedFor == active.id) return

    NoticeCard(
        title = stringResource(R.string.text_input_notice_ime_warning_title),
        message = stringResource(R.string.text_input_notice_ime_warning_message, active.label),
        actionLabel = stringResource(R.string.text_input_notice_ime_warning_action),
        onAction = { context.startActivity(ActiveKeyboard.settingsIntent()) },
        dismissLabel = stringResource(R.string.text_input_notice_dismiss),
        onDismiss = { dismissedFor = active.id },
        tag = "ime-warning",
    )
}

@Composable
private fun NoticeCard(
    title: String,
    message: String,
    actionLabel: String,
    onAction: () -> Unit,
    tag: String,
    dismissLabel: String? = null,
    onDismiss: () -> Unit = {},
) {
    Surface(
        color = MaterialTheme.colorScheme.secondaryContainer,
        contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
        modifier = Modifier.fillMaxWidth().testTag(tag),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleSmall,
                modifier = Modifier.semantics { heading() },
            )
            Text(text = message, style = MaterialTheme.typography.bodySmall)
            Row(horizontalArrangement = Arrangement.End, modifier = Modifier.fillMaxWidth()) {
                if (dismissLabel != null) {
                    TextButton(onClick = onDismiss, modifier = Modifier.testTag("$tag-dismiss")) {
                        Text(dismissLabel)
                    }
                }
                TextButton(onClick = onAction, modifier = Modifier.testTag("$tag-action")) {
                    Text(actionLabel)
                }
            }
        }
    }
}

/** The input method the volunteer is typing with, as reported by Android. */
internal data class ActiveKeyboard(val id: String, val label: String) {
    companion object {
        /** The system screen where the volunteer picks or configures a keyboard. */
        fun settingsIntent(): Intent =
            Intent(Settings.ACTION_INPUT_METHOD_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

        /** Reads `Settings.Secure.DEFAULT_INPUT_METHOD`; null when Android reports none. */
        fun read(context: Context): ActiveKeyboard? {
            val id = Settings.Secure.getString(context.contentResolver, Settings.Secure.DEFAULT_INPUT_METHOD)
                ?.takeIf { it.isNotBlank() } ?: return null
            val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
            val label = imm?.enabledInputMethodList
                ?.firstOrNull { it.id == id }
                ?.loadLabel(context.packageManager)?.toString()
            return ActiveKeyboard(id, label ?: ImeAllowlist.packageOf(id))
        }
    }
}

/** Re-reads the keyboard on every resume: the volunteer can switch it from the notification shade. */
@Composable
private fun rememberActiveKeyboard(context: Context): ActiveKeyboard? {
    var keyboard by remember { mutableStateOf(ActiveKeyboard.read(context)) }
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) keyboard = ActiveKeyboard.read(context)
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    return keyboard
}

/**
 * Keyboards known to honour the "no personalised learning" request and to keep typed text on the
 * device by default: the AOSP keyboard, the vendor system keyboards, and open-source keyboards
 * with no cloud component. Short on purpose. A keyboard that is not here only gets a warning.
 */
object ImeAllowlist {
    private val packages = setOf(
        "com.google.android.inputmethod.latin", // Gboard
        "com.android.inputmethod.latin", // AOSP keyboard
        "com.samsung.android.honeyboard", // Samsung Keyboard
        "com.sec.android.inputmethod", // Samsung Keyboard (older)
        "helium314.keyboard", // HeliBoard
        "org.dslul.openboard.inputmethod.latin", // OpenBoard
        "rkr.simplekeyboard.inputmethod", // Simple Keyboard
        "dev.patrickgold.florisboard", // FlorisBoard
        "com.menny.android.anysoftkeyboard", // AnySoftKeyboard
    )

    /** `Settings.Secure.DEFAULT_INPUT_METHOD` is `package/class`. */
    fun packageOf(inputMethodId: String): String = inputMethodId.substringBefore('/')

    fun isRecognized(inputMethodId: String?): Boolean =
        inputMethodId != null && packageOf(inputMethodId) in packages
}

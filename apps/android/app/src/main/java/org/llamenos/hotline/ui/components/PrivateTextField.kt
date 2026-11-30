package org.llamenos.hotline.ui.components

import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.TextFieldColors
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.platform.InterceptPlatformTextInput
import androidx.compose.ui.platform.PlatformTextInputInterceptor
import androidx.compose.ui.platform.PlatformTextInputMethodRequest
import androidx.compose.ui.platform.PlatformTextInputSession
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.VisualTransformation

/**
 * The only text field the app uses (#3217, Android half of #3168).
 *
 * What a volunteer types here can be a decrypted note, a message or a name. A system keyboard
 * that learns from it, syncs it to a cloud account or offers cloud voice typing would send that
 * off the device, so every field asks the keyboard not to:
 *
 *  - `IME_FLAG_NO_PERSONALIZED_LEARNING` ("incognito"): the keyboard must not learn from, or
 *    sync, what is typed.
 *  - `privateImeOptions` `nm` ("no microphone"): the keyboard is asked to hide its voice key.
 *
 * Both are *requests*. Android lets a keyboard ignore them, and gives an app no way to switch
 * system dictation off, so [ImeGuidance] also warns about a keyboard we do not recognise and the
 * first-unlock notice explains the rest. Nothing here blocks an input method: assistive
 * keyboards are how some volunteers type, and TalkBack, Switch Access and Voice Access are not
 * keyboards at all and are unaffected.
 *
 * The flags are written in [PrivateImeRequest], which wraps the request Compose hands the
 * platform and edits the [EditorInfo] it fills in. `KeyboardOptions` offers no such flag, so
 * [InterceptPlatformTextInput] is the mechanism; it is `@ExperimentalComposeUiApi`, verified
 * against the Compose UI version in `gradle/libs.versions.toml`.
 *
 * `PrivateTextFieldGuardTest` fails the build if any other source file calls a raw text field.
 */
@Composable
fun PrivateOutlinedTextField(
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    readOnly: Boolean = false,
    textStyle: TextStyle = LocalTextStyle.current,
    label: @Composable (() -> Unit)? = null,
    placeholder: @Composable (() -> Unit)? = null,
    leadingIcon: @Composable (() -> Unit)? = null,
    trailingIcon: @Composable (() -> Unit)? = null,
    prefix: @Composable (() -> Unit)? = null,
    suffix: @Composable (() -> Unit)? = null,
    supportingText: @Composable (() -> Unit)? = null,
    isError: Boolean = false,
    visualTransformation: VisualTransformation = VisualTransformation.None,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    keyboardActions: KeyboardActions = KeyboardActions.Default,
    singleLine: Boolean = false,
    maxLines: Int = if (singleLine) 1 else Int.MAX_VALUE,
    minLines: Int = 1,
    interactionSource: MutableInteractionSource? = null,
    shape: Shape = OutlinedTextFieldDefaults.shape,
    colors: TextFieldColors = OutlinedTextFieldDefaults.colors(),
) {
    PrivateTextInput {
        OutlinedTextField(
            value = value,
            onValueChange = onValueChange,
            modifier = modifier,
            enabled = enabled,
            readOnly = readOnly,
            textStyle = textStyle,
            label = label,
            placeholder = placeholder,
            leadingIcon = leadingIcon,
            trailingIcon = trailingIcon,
            prefix = prefix,
            suffix = suffix,
            supportingText = supportingText,
            isError = isError,
            visualTransformation = visualTransformation,
            keyboardOptions = keyboardOptions,
            keyboardActions = keyboardActions,
            singleLine = singleLine,
            maxLines = maxLines,
            minLines = minLines,
            interactionSource = interactionSource,
            shape = shape,
            colors = colors,
        )
    }
}

/** Applies the privacy flags to every text field composed inside [content]. */
@OptIn(ExperimentalComposeUiApi::class)
@Composable
internal fun PrivateTextInput(content: @Composable () -> Unit) {
    val interceptor = remember { PrivateImeInterceptor }
    InterceptPlatformTextInput(interceptor, content)
}

/** Asks the keyboard not to learn from, or offer voice input for, the field being edited. */
internal fun applyPrivateImeAttributes(outAttributes: EditorInfo) {
    outAttributes.imeOptions = outAttributes.imeOptions or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
    outAttributes.privateImeOptions = withPrivateImeOption(outAttributes.privateImeOptions, NO_MICROPHONE)
}

/** Gboard's (and compatible keyboards') "no microphone" private IME option. */
internal const val NO_MICROPHONE = "nm"

/** Adds [option] to a comma-separated `privateImeOptions` string without dropping what is there. */
internal fun withPrivateImeOption(existing: String?, option: String): String {
    val options = existing.orEmpty().split(',').map { it.trim() }.filter { it.isNotEmpty() }
    return if (option in options) options.joinToString(",") else (options + option).joinToString(",")
}

/** Wraps the request Compose starts so the [EditorInfo] it fills in carries the flags. */
@OptIn(ExperimentalComposeUiApi::class)
internal class PrivateImeRequest(
    private val delegate: PlatformTextInputMethodRequest,
) : PlatformTextInputMethodRequest {
    override fun createInputConnection(outAttributes: EditorInfo): InputConnection {
        // Compose assigns imeOptions inside the delegate, so the flags go on afterwards.
        val connection = delegate.createInputConnection(outAttributes)
        applyPrivateImeAttributes(outAttributes)
        return connection
    }
}

@OptIn(ExperimentalComposeUiApi::class)
internal object PrivateImeInterceptor : PlatformTextInputInterceptor {
    override suspend fun interceptStartInputMethod(
        request: PlatformTextInputMethodRequest,
        nextHandler: PlatformTextInputSession,
    ): Nothing = nextHandler.startInputMethod(PrivateImeRequest(request))
}

package org.llamenos.hotline.ui.components

import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.platform.PlatformTextInputMethodRequest
import androidx.compose.ui.platform.PlatformTextInputSession
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.Modifier
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.screenshots.ScreenshotTestApp
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * #3217: every text field asks the keyboard for no personalised learning and no voice input.
 *
 * The first test drives the real field. It focuses it, then asks Compose's view for the
 * [EditorInfo] it would hand the keyboard — the thing the keyboard actually reads — so a wrapper
 * that compiles but never intercepts fails here, and so does a raw field next to it.
 */
@OptIn(ExperimentalComposeUiApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = ScreenshotTestApp::class)
class PrivateTextFieldTest {

    @get:Rule
    val composeRule = createAndroidComposeRule<ComponentActivity>()

    private fun allViews(root: View): List<View> =
        listOf(root) + ((root as? ViewGroup)?.let { g -> (0 until g.childCount).flatMap { allViews(g.getChildAt(it)) } } ?: emptyList())

    /** The EditorInfo the keyboard would receive for the field that currently has focus. */
    private fun editorInfoForFocusedField(): EditorInfo {
        val decor = composeRule.activity.window.decorView
        val info = EditorInfo()
        val view = allViews(decor).first { it.javaClass.simpleName == "AndroidComposeView" }
        checkNotNull(view.onCreateInputConnection(info)) { "no input connection: the field is not focused" }
        return info
    }

    @Test
    fun `a focused PrivateOutlinedTextField hands the keyboard both flags`() {
        composeRule.setContent {
            var text by remember { mutableStateOf("") }
            PrivateOutlinedTextField(value = text, onValueChange = { text = it }, modifier = Modifier.testTag("field"))
        }
        composeRule.onNodeWithTag("field").performClick()
        composeRule.waitForIdle()

        val info = editorInfoForFocusedField()
        assertTrue(
            "IME_FLAG_NO_PERSONALIZED_LEARNING missing: imeOptions=${info.imeOptions}",
            info.imeOptions and EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING != 0,
        )
        assertTrue("no-microphone option missing: '${info.privateImeOptions}'", NO_MICROPHONE in info.privateImeOptions.split(','))
    }

    @Test
    fun `a raw OutlinedTextField does not carry the flags, so the check above can fail`() {
        composeRule.setContent {
            var text by remember { mutableStateOf("") }
            OutlinedTextField(value = text, onValueChange = { text = it }, modifier = Modifier.testTag("raw"))
        }
        composeRule.onNodeWithTag("raw").performClick()
        composeRule.waitForIdle()

        val info = editorInfoForFocusedField()
        assertEquals(0, info.imeOptions and EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING)
        assertFalse(NO_MICROPHONE in info.privateImeOptions.orEmpty().split(','))
    }

    @Test
    fun `text entry still works through the wrapper`() {
        var captured = ""
        composeRule.setContent {
            var text by remember { mutableStateOf("") }
            PrivateOutlinedTextField(
                value = text,
                onValueChange = { text = it; captured = it },
                modifier = Modifier.testTag("field"),
            )
        }
        composeRule.onNodeWithTag("field").performTextInput("hello")
        composeRule.waitForIdle()
        assertEquals("hello", captured)
    }

    @Test
    fun `the notice sits beside a field and never blocks typing`() {
        var captured = ""
        var dismissed = false
        composeRule.setContent {
            var text by remember { mutableStateOf("") }
            Column {
                TextInputPrivacyNotice(onDismiss = { dismissed = true })
                PrivateOutlinedTextField(
                    value = text,
                    onValueChange = { text = it; captured = it },
                    modifier = Modifier.testTag("field"),
                )
                Text("x")
            }
        }
        composeRule.onNodeWithTag("text-input-privacy-notice").assertExists()
        composeRule.onNodeWithTag("field").performTextInput("abc")
        composeRule.waitForIdle()
        assertEquals("abc", captured)
        composeRule.onNodeWithTag("text-input-privacy-notice-action").performClick()
        assertTrue(dismissed)
    }

    @Test
    fun `the first-unlock notice shows until it is dismissed, then never again`() {
        val store = InMemoryKeyValueStore()
        composeRule.setContent { FirstUnlockTextInputNotice(store = store) }
        composeRule.onNodeWithTag("text-input-privacy-notice").assertExists()
        assertFalse(store.contains(KEY_TEXT_INPUT_NOTICE_SEEN))

        composeRule.onNodeWithTag("text-input-privacy-notice-action").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("text-input-privacy-notice").assertDoesNotExist()
        assertTrue(store.contains(KEY_TEXT_INPUT_NOTICE_SEEN))
    }

    @Test
    fun `the first-unlock notice stays away once it has been seen`() {
        val store = InMemoryKeyValueStore().apply { store(KEY_TEXT_INPUT_NOTICE_SEEN, "true") }
        composeRule.setContent { FirstUnlockTextInputNotice(store = store) }
        composeRule.onNodeWithTag("text-input-privacy-notice").assertDoesNotExist()
    }

    @Test
    fun `applyPrivateImeAttributes keeps existing options and is idempotent`() {
        val info = EditorInfo().apply {
            imeOptions = EditorInfo.IME_ACTION_DONE
            privateImeOptions = "foo=1"
        }
        applyPrivateImeAttributes(info)
        applyPrivateImeAttributes(info)
        assertEquals(EditorInfo.IME_ACTION_DONE, info.imeOptions and EditorInfo.IME_MASK_ACTION)
        assertNotEquals(0, info.imeOptions and EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING)
        assertEquals("foo=1,nm", info.privateImeOptions)
    }

    @Test
    fun `the interceptor wraps the request it forwards to the platform`() {
        var forwarded: PlatformTextInputMethodRequest? = null
        val delegate = PlatformTextInputMethodRequest { _ -> error("not needed") }
        val session = object : PlatformTextInputSession {
            override val view: View get() = error("unused")
            override suspend fun startInputMethod(request: PlatformTextInputMethodRequest): Nothing {
                forwarded = request
                throw StopSession()
            }
        }
        try {
            runBlocking { PrivateImeInterceptor.interceptStartInputMethod(delegate, session) }
        } catch (_: StopSession) {
        }
        assertTrue(forwarded is PrivateImeRequest)
    }

    private class StopSession : RuntimeException()
}

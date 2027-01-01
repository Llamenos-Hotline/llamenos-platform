package org.llamenos.hotline.ui.components

import android.app.Application
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.signedInAs
import org.llamenos.hotline.R
import org.llamenos.hotline.ScriptedBackend
import org.llamenos.hotline.ScriptedBackend.Answer
import org.llamenos.hotline.api.NetworkMonitor
import org.llamenos.hotline.service.OfflineQueue
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/**
 * A write the server refused is shown, with a reason in the user's language, until the user
 * discards it — while online and with nothing else waiting (#3661).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class OfflineBannerRefusalTest {

    @get:Rule
    val compose = createComposeRule()

    private val networkMonitor = mockk<NetworkMonitor> {
        every { isOnline } returns MutableStateFlow(true)
    }

    private fun string(id: Int, vararg args: Any) = RuntimeEnvironment.getApplication().getString(id, *args)

    private fun refusedBy(answer: Answer): OfflineQueue {
        val queue = OfflineQueue(InMemoryKeyValueStore(), networkMonitor, signedInAs("identity-a"))
        queue.apiService = ScriptedBackend { answer }.apiService
        queue.enqueue("/api/hubs/hub-a/notes", "POST", """{"encryptedContent":"abc"}""")
        runTest { queue.replay() }
        compose.setContent { OfflineBanner(networkMonitor, queue) }
        return queue
    }

    @Test
    fun `a saved queue that cannot be read is shown until it is discarded`() {
        val store = InMemoryKeyValueStore().also { it.store("offline-queue", "not a queue") }
        val queue = OfflineQueue(store, networkMonitor, signedInAs("identity-a"))
        compose.setContent { OfflineBanner(networkMonitor, queue) }

        compose.onNodeWithText(string(R.string.offline_queue_unreadable), useUnmergedTree = true).assertIsDisplayed()

        compose.onNodeWithTag("offline-queue-discard").performClick()

        compose.onNodeWithTag("offline-queue-unreadable").assertDoesNotExist()
        assertEquals(null, store.retrieve("offline-queue"))
    }

    private fun assertReason(expected: String) {
        compose.onNodeWithTag("offline-refused-reason", useUnmergedTree = true)
            .assertIsDisplayed()
            .assertTextEquals(expected)
    }

    private val conflict = Answer(409, """{"error":"SERVER ENGLISH","code":"note_conflict"}""")

    @Test
    fun `a refusal is shown with its reason until dismissed`() {
        val queue = refusedBy(conflict)

        compose.onNodeWithText(string(R.string.offline_rejected), useUnmergedTree = true).assertIsDisplayed()
        assertReason(string(R.string.offline_refused_code, "note_conflict"))
        compose.onNodeWithText("SERVER ENGLISH", substring = true, useUnmergedTree = true).assertDoesNotExist()

        compose.onNodeWithTag("offline-refused-dismiss").performClick()

        compose.onNodeWithTag("offline-refused").assertDoesNotExist()
        assertEquals(0, queue.getQueue().size)
    }

    @Test
    @Config(qualifiers = "es")
    fun `the reason is in the user's language`() {
        refusedBy(conflict)

        assertReason("Código de error: note_conflict")
    }

    @Test
    fun `a code with no wording of its own is named, not quoted from the server`() {
        refusedBy(Answer(409, """{"error":"SERVER ENGLISH","code":"key_reused"}"""))

        assertReason(string(R.string.offline_refused_code, "key_reused"))
        compose.onNodeWithText("SERVER ENGLISH", substring = true, useUnmergedTree = true).assertDoesNotExist()
    }

    @Test
    fun `a refusal with no code is named by its status, not quoted from the server`() {
        refusedBy(Answer(403, """{"error":"SERVER ENGLISH"}"""))

        assertReason(string(R.string.offline_refused_code, "HTTP 403"))
        compose.onNodeWithText("SERVER ENGLISH", substring = true, useUnmergedTree = true).assertDoesNotExist()
    }
}

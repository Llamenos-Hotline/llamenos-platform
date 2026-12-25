package org.llamenos.hotline.crypto

import android.app.Application
import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import io.mockk.every
import io.mockk.just
import io.mockk.mockk
import io.mockk.mockkConstructor
import io.mockk.mockkStatic
import io.mockk.runs
import io.mockk.unmockkAll
import io.mockk.verify
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.R
import org.llamenos.hotline.ui.KeyWipeIncompleteDialog
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/**
 * A wipe whose disk write fails is never reported as done (#4065). The real [KeystoreService]
 * runs; only its preferences are replaced, by ones whose synchronous commit fails as many
 * times as a test says (Robolectric has no AndroidKeyStore, and a real file system does not
 * fail on demand).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class KeystoreServiceWipeFailureTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val context: Context = RuntimeEnvironment.getApplication()
    private val prefs = mockk<SharedPreferences>()
    private val editor = mockk<SharedPreferences.Editor>()
    private lateinit var service: KeystoreService

    /** Disk commits attempted, in order. */
    private var commits = 0

    /** The PIN-encrypted keys on the disk: the identity the store holds. */
    private var storedKeys: String? = "identity A"

    /** Whether the edit being committed is a clear. */
    private var clearStaged = false

    /** Commits fail until the [succeedOn]-th (never, if null). A clear that commits empties the disk. */
    private fun commitsSucceedOn(succeedOn: Int?) {
        every { editor.commit() } answers {
            commits++
            val ok = succeedOn != null && commits >= succeedOn
            if (ok && clearStaged) storedKeys = null
            clearStaged = false
            ok
        }
    }

    @Before
    fun setUp() {
        every { prefs.edit() } returns editor
        every { editor.clear() } answers {
            clearStaged = true
            editor
        }
        every { editor.putInt(any(), any()) } returns editor
        every { editor.putLong(any(), any()) } returns editor
        every { editor.putString(any(), any()) } answers {
            if (firstArg<String>() == KeystoreService.KEY_ENCRYPTED_KEYS) storedKeys = secondArg()
            editor
        }
        every { prefs.getString(KeystoreService.KEY_ENCRYPTED_KEYS, null) } answers { storedKeys }
        context.getSharedPreferences("key_wipe_pending", Context.MODE_PRIVATE).edit().clear().commit()
        every { prefs.contains(any()) } returns false
        every { editor.apply() } just runs
        mockkConstructor(MasterKey.Builder::class)
        every { anyConstructed<MasterKey.Builder>().build() } returns mockk()
        mockkStatic(EncryptedSharedPreferences::class)
        every {
            EncryptedSharedPreferences.create(any<Context>(), any(), any<MasterKey>(), any(), any())
        } returns prefs
        service = KeystoreService(context)
    }

    @After
    fun tearDown() = unmockkAll()

    /** Opens the store, as the first read of a launch does. */
    private fun open(service: KeystoreService) {
        service.contains(KeystoreService.KEY_ENCRYPTED_KEYS)
    }

    @Test
    fun `a remote wipe that never reaches the disk is retried once, reported, and the user is told`() {
        commitsSucceedOn(null)

        assertFalse("the wipe is not reported as done", service.wipeAll())

        assertEquals("the clear is tried once more", 2, commits)
        assertTrue("the user is told the keys remain", service.wipeIncomplete.value)
    }

    @Test
    fun `a logout clear that never reaches the disk is reported`() {
        commitsSucceedOn(null)

        assertFalse(service.clear())

        assertEquals(2, commits)
        assertTrue(service.wipeIncomplete.value)
    }

    @Test
    fun `a clear that reaches the disk on the retry is done, with nothing to tell`() {
        commitsSucceedOn(2)

        assertTrue(service.clear())

        assertEquals(2, commits)
        assertFalse(service.wipeIncomplete.value)
    }

    @Test
    fun `a clear that reaches the disk is done once, with no retry`() {
        commitsSucceedOn(1)

        assertTrue(service.wipeAll())

        assertEquals(1, commits)
        assertFalse(service.wipeIncomplete.value)
    }

    @Test
    fun `a lockout wipe that never reaches the disk is not reported as wiped`() {
        every { prefs.getInt(KeystoreService.KEY_FAILED_ATTEMPTS, 0) } returns KeystoreService.MAX_ATTEMPTS - 1
        commitsSucceedOn(null)

        assertEquals(PinLockoutState.WipeIncomplete, service.recordFailedAttempt())

        verify(exactly = 2) { editor.clear() }
        assertTrue(service.wipeIncomplete.value)
    }

    @Test
    fun `a wipe an earlier run could not finish is finished at the next launch`() {
        commitsSucceedOn(null)
        assertFalse(service.wipeAll())

        // The next launch, on a disk that writes again.
        commits = 0
        commitsSucceedOn(1)
        val nextLaunch = KeystoreService(context).also(::open)

        assertEquals("the interrupted wipe is run again as the store opens", 1, commits)
        assertFalse(nextLaunch.wipeIncomplete.value)

        // And once it is done, it is never run again.
        open(KeystoreService(context))
        assertEquals(1, commits)
    }

    @Test
    fun `a wipe that still fails at the next launch tells the user again`() {
        commitsSucceedOn(null)
        assertFalse(service.wipeAll())

        val nextLaunch = KeystoreService(context).also(::open)

        assertEquals("two attempts per run", 4, commits)
        assertTrue(nextLaunch.wipeIncomplete.value)
    }

    @Test
    fun `nothing is wiped at launch when no wipe was interrupted`() {
        commitsSucceedOn(1)

        open(service)

        assertEquals(0, commits)
    }

    @Test
    fun `a wipe still pending in this run is finished by the next write that reaches the disk, and then forgotten`() {
        commitsSucceedOn(null)
        assertFalse("a logout whose clear failed", service.clear())

        // The user enrolls again in the same run, on a disk that writes again.
        commits = 0
        commitsSucceedOn(1)
        service.store(KeystoreService.KEY_ENCRYPTED_KEYS, "the new identity")

        assertEquals("the write is committed, not queued", 1, commits)
        verify(exactly = 2) { editor.clear() }
        assertEquals("the new identity", storedKeys)

        // The next launch must not wipe the new identity.
        open(KeystoreService(context))
        assertEquals(1, commits)
        assertEquals("the new identity", storedKeys)
    }

    @Test
    fun `an identity written after a failed clear is never cleared by that clear`() {
        commitsSucceedOn(null)
        assertFalse(service.wipeAll())

        // Identity B goes in while the disk still refuses, then the disk recovers.
        service.store(KeystoreService.KEY_ENCRYPTED_KEYS, "identity B")
        commitsSucceedOn(commits + 1)
        service.store(KeystoreService.KEY_DEVICE_ID, "device B")

        verify(exactly = 2) { editor.clear() }
        assertEquals("identity B", storedKeys)
    }

    @Test
    fun `a wipe of an identity written after a failed clear destroys it at the next launch`() {
        commitsSucceedOn(null)
        assertFalse("A's wipe fails", service.wipeAll())
        service.store(KeystoreService.KEY_ENCRYPTED_KEYS, "identity B")
        assertFalse("and so does B's", service.wipeAll())

        commits = 0
        commitsSucceedOn(1)
        open(KeystoreService(context))

        assertEquals("B is destroyed at the next launch", null, storedKeys)
        assertEquals(1, commits)
    }

    @Test
    fun `a lockout counter left by a failed wipe never reads as wiped while the keys remain`() {
        every { prefs.getInt(KeystoreService.KEY_FAILED_ATTEMPTS, 0) } returns KeystoreService.MAX_ATTEMPTS
        commitsSucceedOn(null)

        assertEquals(PinLockoutState.WipeIncomplete, service.checkLockoutState())
        assertTrue(service.wipeIncomplete.value)

        commits = 0
        commitsSucceedOn(1)
        assertEquals("the wipe is retried, and only a wipe that takes reads as wiped", PinLockoutState.Wiped, service.checkLockoutState())
    }

    /**
     * The pending-wipe preferences, apart from the store, whose removals never reach the disk:
     * the flag is written, but its removal after a clear that did take is lost.
     */
    private fun contextWhoseFlagRemovalFails(): Context {
        val values = mutableMapOf<String, Set<String>>()
        val pending = mockk<SharedPreferences>()
        every { pending.getStringSet(any(), any()) } answers { values[firstArg()] ?: secondArg() }
        every { pending.edit() } answers {
            val staged = mutableMapOf<String, Set<String>>()
            var removing = false
            val edit = mockk<SharedPreferences.Editor>()
            every { edit.putStringSet(any(), any()) } answers {
                staged[firstArg()] = secondArg()
                edit
            }
            every { edit.remove(any()) } answers {
                removing = true
                edit
            }
            every { edit.commit() } answers {
                if (removing) false else true.also { values.putAll(staged) }
            }
            edit
        }
        return object : ContextWrapper(context) {
            override fun getSharedPreferences(name: String, mode: Int): SharedPreferences = pending
        }
    }

    @Test
    fun `a pending-wipe flag left by a wipe that took never destroys an identity created since`() {
        val disk = contextWhoseFlagRemovalFails()
        commitsSucceedOn(1)
        val run = KeystoreService(disk)

        assertTrue("identity A is wiped, though its flag stays on the disk", run.wipeAll())
        assertEquals(null, storedKeys)

        // The user creates identity B in the same run; nothing wipes it on the way in.
        run.store(KeystoreService.KEY_ENCRYPTED_KEYS, "identity B")
        assertEquals("identity B", storedKeys)
        assertEquals("only A's clear was committed", 1, commits)

        // The next launch finds A's flag, and B stored: the flag is not for B.
        val nextLaunch = KeystoreService(disk).also(::open)

        assertEquals("identity B survives", "identity B", storedKeys)
        assertEquals("nothing was cleared at launch", 1, commits)
        assertFalse(nextLaunch.wipeIncomplete.value)
    }

    @Test
    fun `a wipe that failed is still finished at launch for the identity it was for`() {
        commitsSucceedOn(null)
        assertFalse(service.wipeAll())
        assertEquals("identity A is still on the disk", "identity A", storedKeys)

        commits = 0
        commitsSucceedOn(1)
        open(KeystoreService(context))

        assertEquals("A is destroyed at the next launch", null, storedKeys)
        assertEquals(1, commits)
    }

    @Test
    fun `the user is told until they dismiss the notice`() {
        commitsSucceedOn(null)
        service.wipeAll()

        composeRule.setContent {
            val incomplete by service.wipeIncomplete.collectAsState()
            KeyWipeIncompleteDialog(incomplete, onDismiss = service::acknowledgeWipeIncomplete)
        }
        composeRule.onNodeWithTag("wipe-incomplete-notice").assertIsDisplayed()
        composeRule.onNodeWithText(context.getString(R.string.one_tap_wipe_incomplete)).assertIsDisplayed()

        composeRule.onNodeWithTag("wipe-incomplete-notice-ok").performClick()

        composeRule.onNodeWithTag("wipe-incomplete-notice").assertDoesNotExist()
        assertFalse(service.wipeIncomplete.value)
    }
}

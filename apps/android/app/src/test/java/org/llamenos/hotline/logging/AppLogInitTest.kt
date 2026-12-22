package org.llamenos.hotline.logging

import io.mockk.every
import io.mockk.mockk
import io.mockk.mockkStatic
import io.mockk.unmockkStatic
import io.mockk.verify
import org.junit.After
import org.junit.Test
import org.linphone.core.Factory

/**
 * #3916: [AppLog.init] sets the Linphone SDK's logcat policy. It runs at process start,
 * outside LinphoneService.initialize()'s try/catch, so a missing native library must not
 * crash startup, and the SDK's logcat switch must follow the build: full detail in debug,
 * nothing in release. (What release builds remove from logcat is checked by the
 * `checkReleaseLibraryLogcat` and `checkReleaseApkLogcat` Gradle tasks.)
 */
class AppLogInitTest {

    @After
    fun tearDown() {
        AppLog.debugOverride = null
        unmockkStatic(Factory::class)
    }

    @Test
    fun `init does not crash when the Linphone native library is unavailable`() {
        mockkStatic(Factory::class)
        every { Factory.instance() } throws UnsatisfiedLinkError("no liblinphone on the JVM unit-test path")
        // Startup must survive a missing native library — the app stays usable without
        // in-app calling. Before the fix this propagated out of onCreate.
        AppLog.debugOverride = false
        AppLog.init()
        AppLog.debugOverride = true
        AppLog.init()
    }

    @Test
    fun `init enables Linphone logcat in debug and disables it in release`() {
        mockkStatic(Factory::class)
        val factory = mockk<Factory>(relaxed = true)
        every { Factory.instance() } returns factory

        AppLog.debugOverride = true
        AppLog.init()
        verify { factory.enableLogcatLogs(true) }

        AppLog.debugOverride = false
        AppLog.init()
        verify { factory.enableLogcatLogs(false) }
    }
}

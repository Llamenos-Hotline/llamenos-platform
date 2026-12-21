package org.llamenos.hotline.logging

import io.mockk.every
import io.mockk.mockk
import io.mockk.mockkStatic
import io.mockk.unmockkStatic
import io.mockk.verify
import okhttp3.internal.platform.Platform
import okhttp3.internal.platform.android.AndroidLog
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Before
import org.junit.Test
import org.linphone.core.Factory
import java.util.logging.Level
import java.util.logging.Logger

/**
 * #3916 / #3922: [AppLog.init] installs the third-party logcat policy.
 *
 * F1 — On Android, Gradle resolves `com.squareup.okhttp3:okhttp` to the **okhttp-android**
 * artifact (confirmed against `releaseRuntimeClasspath`), whose `AndroidLog.enable()`
 * attaches a logcat handler and sets the level of EVERY `okhttp3*` logger when OkHttp's
 * platform is first built — via the androidx.startup `PlatformInitializer` it registers,
 * which runs before Application.onCreate. These tests exercise the REAL artifact (it is on
 * the unit-test classpath, resolved the same way as release). The silencing must cover every
 * configured logger, not just the `okhttp3` root, and must be the last word after OkHttp has
 * initialised. With the old root-only silencing the children stay at the level enable() set
 * and these assertions fail. They run against unminified classes; what R8 does to the names,
 * and to `Platform.log()`, is checked by the `checkReleaseOkHttpLogcat` Gradle task.
 *
 * F6 — init() runs at process start, outside LinphoneService.initialize()'s try/catch. A
 * missing native library must not crash startup, and the SDK's logcat switch must follow the
 * build: full detail in debug, nothing in release.
 */
class AppLogInitTest {

    /** The loggers okhttp-android's AndroidLog.knownLoggers configures (5.3.2). */
    private val okhttpLoggers = listOf(
        "okhttp3",
        "okhttp3.OkHttpClient",
        "okhttp3.internal.http2.Http2",
        "okhttp3.internal.concurrent.TaskRunner",
        "okhttp3.mockwebserver.MockWebServer",
    )

    @Before
    fun setUp() {
        AppLog.debugOverride = false
        // Reset levels so each test starts from "not silenced". AndroidLog.configuredLoggers
        // is left alone: enable() levels a logger only once per process, exactly as on a
        // device, so a re-enable after init() is a no-op that must not resurrect the levels.
        for (name in okhttpLoggers) Logger.getLogger(name).level = null
    }

    @After
    fun tearDown() {
        AppLog.debugOverride = null
        AppLog.sink = null
        for (name in okhttpLoggers) Logger.getLogger(name).level = null
        unmockkStatic(Factory::class)
    }

    @Test
    fun `release silencing survives OkHttp initialising and covers every logger`() {
        // OkHttp's platform initialises first (androidx.startup runs before onCreate):
        // enable() sets each logger's level from Log.isLoggable and attaches its handler.
        Platform.get()
        AppLog.init()
        // A later re-enable must not resurrect the levels — init() was the last word.
        AndroidLog.enable()
        for (name in okhttpLoggers) {
            val logger = Logger.getLogger(name)
            assertEquals("release must silence $name", Level.OFF, logger.level)
            assertFalse("$name must not be loggable in release", logger.isLoggable(Level.WARNING))
        }
    }

    @Test
    fun `init silences every configured logger, not just the okhttp3 root`() {
        AppLog.init()
        // The children carry their own level and handler with useParentHandlers=false, so a
        // root-only OFF leaves them logging. Each must be OFF in its own right.
        for (name in okhttpLoggers) {
            assertEquals("release must silence $name directly", Level.OFF, Logger.getLogger(name).level)
        }
    }

    @Test
    fun `init initialises the OkHttp platform itself before setting levels`() {
        AppLog.init()
        // init() forces Platform.get() so enable() has run and the OFF levels are not later
        // reset by OkHttp's first-use initialisation.
        assertNotNull("init() must initialise the OkHttp platform", Platform.get())
        for (name in okhttpLoggers) {
            assertEquals(Level.OFF, Logger.getLogger(name).level)
        }
    }

    @Test
    fun `debug leaves OkHttp logging untouched`() {
        AppLog.debugOverride = true
        AppLog.init()
        for (name in okhttpLoggers) {
            assertFalse("debug must not force $name OFF", Logger.getLogger(name).level == Level.OFF)
        }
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

package org.llamenos.hotline

import android.app.Application
import io.mockk.every
import io.mockk.spyk
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.logging.AppLog
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.io.IOException
import java.io.PrintWriter
import java.io.StringWriter

/**
 * #3923: a crash report holds what a release log may hold (#3916) — exception class names,
 * HTTP status codes and stack frames. Never an exception message, anywhere in the cause and
 * suppressed chain. The marker stands in for response content.
 *
 * Crashes are real ones: thrown on a thread, reaching the handler [CrashReporter.install] set.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class CrashReporterTest {

    private val context = RuntimeEnvironment.getApplication()
    private var originalHandler: Thread.UncaughtExceptionHandler? = null

    /** What the reporter handed on to the handler that was there before it (Android's). */
    private var handedOn: Throwable? = null

    private lateinit var reporter: CrashReporter

    @Before
    fun setUp() {
        originalHandler = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { _, throwable -> handedOn = throwable }
        AppLog.debugOverride = false
        // Consent lives in a Keystore-backed store the JVM does not have, and nothing
        // grants it in the app yet.
        reporter = spyk(CrashReporter(context, InMemoryKeyValueStore()))
        every { reporter.crashReportingEnabled } returns true
    }

    @After
    fun tearDown() {
        Thread.setDefaultUncaughtExceptionHandler(originalHandler)
        AppLog.debugOverride = null
    }

    private fun crash(throwable: Throwable) {
        reporter.install()
        val thread = Thread({ throw throwable }, "worker-$MARKER")
        thread.start()
        thread.join()
    }

    /** A marker in every message: the exception, its cause, and suppressed ones at both levels. */
    private fun markedException(): Throwable {
        val cause = ApiException(503, MARKER)
        cause.addSuppressed(SerializationException("cause-suppressed $MARKER"))
        val exception = IllegalStateException("outer $MARKER", cause)
        exception.addSuppressed(IOException("suppressed $MARKER", RuntimeException("deep $MARKER")))
        return exception
    }

    private fun assertDescribesTheChain(report: String) {
        assertFalse(report, report.contains(MARKER))
        for (expected in listOf(
            "java.lang.IllegalStateException",
            "Caused by: org.llamenos.hotline.api.ApiException HTTP 503",
            "Suppressed: java.io.IOException",
            "Caused by: java.lang.RuntimeException",
            "Suppressed: kotlinx.serialization.SerializationException",
            "at org.llamenos.hotline.CrashReporterTest",
        )) {
            assertTrue("missing '$expected' in:\n$report", report.contains(expected))
        }
    }

    private fun printed(throwable: Throwable): String {
        val writer = StringWriter()
        throwable.printStackTrace(PrintWriter(writer))
        return writer.toString()
    }

    @Test
    fun `the crash file holds class names and frames and no message`() {
        crash(markedException())

        assertDescribesTheChain(reporter.getCrashLogs().single().readText())
    }

    @Test
    fun `the upload body holds class names and frames and no message`() {
        val server = MockWebServer()
        server.enqueue(MockResponse().setResponseCode(200))
        server.start()
        try {
            reporter.setSentryDsn("http://publickey@${server.hostName}:${server.port}/7")
            crash(markedException())

            assertEquals(1, runBlocking { reporter.uploadPendingCrashLogs() })

            val body = server.takeRequest().body.readUtf8()
            assertFalse(body, body.contains(MARKER))
            val event = Json.parseToJsonElement(body).jsonObject
            val value = event.getValue("exception").jsonObject.getValue("values").jsonArray.single()
            assertEquals(
                "java.lang.IllegalStateException",
                value.jsonObject.getValue("type").jsonPrimitive.content,
            )
            assertNull(value.jsonObject["value"])
            assertDescribesTheChain(
                event.getValue("extra").jsonObject.getValue("raw_crash_log").jsonPrimitive.content,
            )
            assertTrue("uploaded reports are deleted", reporter.getCrashLogs().isEmpty())
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `a release build hands Android's handler no message`() {
        crash(markedException())

        assertDescribesTheChain(printed(handedOn!!))
        assertNull(handedOn!!.message)
        assertNull(handedOn!!.cause!!.message)
    }

    @Test
    fun `a debug build hands Android's handler the exception itself`() {
        AppLog.debugOverride = true
        val exception = markedException()

        crash(exception)

        assertSame(exception, handedOn)
        assertFalse(
            "the file follows the release rule in every build",
            reporter.getCrashLogs().single().readText().contains(MARKER),
        )
    }

    @Test
    fun `a circular cause chain is still reported`() {
        val first = IllegalStateException(MARKER)
        val second = IOException(MARKER, first)
        first.initCause(second)

        crash(first)

        val report = reporter.getCrashLogs().single().readText()
        assertFalse(report, report.contains(MARKER))
        assertTrue(report, report.contains("Caused by: java.io.IOException"))
    }

    @Test
    fun `report files written before the rule are deleted at startup`() {
        // Where earlier versions kept reports, messages and all.
        val old = File(context.filesDir, "crashes/crash_2026-01-01_00-00-00.txt")
        old.parentFile!!.mkdirs()
        old.writeText("java.lang.IllegalStateException: $MARKER")

        reporter.install()

        assertFalse(old.exists())
        assertFalse(old.parentFile!!.exists())
        assertTrue(reporter.getCrashLogs().isEmpty())
    }

    private companion object {
        const val MARKER = "marker-7f3a9c"
    }
}

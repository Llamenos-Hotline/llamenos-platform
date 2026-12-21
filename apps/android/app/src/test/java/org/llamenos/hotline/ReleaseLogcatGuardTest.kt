package org.llamenos.hotline

import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Guard for #3916 (release logcat decision): app code never calls `android.util.Log`
 * directly — in either spelling, `Log.x` or fully qualified `android.util.Log.x` — and
 * never writes a stack trace or stdout/stderr to logcat. Every log call goes through
 * [org.llamenos.hotline.logging.AppLog], the one place that enforces what a release
 * build may log: fixed text, exception class names and HTTP status codes only.
 *
 * Reads the real main sources, not a mock. A new direct `Log` call anywhere in main
 * fails here until it is routed through AppLog. Test sources (test/, androidTest/)
 * are not shipped in the release APK and are out of scope.
 */
class ReleaseLogcatGuardTest {

    private val mainDir: File = listOf(File("src/main"), File("app/src/main"))
        .firstOrNull { it.isDirectory }
        ?: error("cannot find src/main from ${File(".").absolutePath}")

    private val sources: List<File> =
        mainDir.walkTopDown().filter { it.isFile && it.extension == "kt" }.toList()

    @Test
    fun `the one enforcement point exists`() {
        assertTrue(
            "logging/AppLog.kt is missing — the release logcat decision has no enforcement point",
            File(mainDir, "java/org/llamenos/hotline/logging/AppLog.kt").isFile,
        )
    }

    @Test
    fun `no main source calls android util Log outside AppLog`() {
        val violations = sources.filter { it.name != "AppLog.kt" }.flatMap { file ->
            Regex("""android\.util\.Log|\bLog\s*\.\s*(v|d|i|w|e|wtf)\s*\(""")
                .findAll(file.readText())
                .map { "${file.relativeTo(mainDir)}: ${it.value.trim()}" }
                .toList()
        }
        assertTrue(
            "route these through org.llamenos.hotline.logging.AppLog (#3916):\n" +
                violations.joinToString("\n"),
            violations.isEmpty(),
        )
    }

    @Test
    fun `no main source prints a stack trace or writes to stdout or stderr`() {
        // printStackTrace() with no argument goes to System.err, which Android redirects
        // to logcat. printStackTrace(writer) writes to the given writer instead —
        // CrashReporter's private crash file — and is not a logcat write.
        val violations = sources.flatMap { file ->
            Regex("""\.printStackTrace\s*\(\s*\)|System\s*\.\s*(out|err)\s*\.\s*print""")
                .findAll(file.readText())
                .map { "${file.relativeTo(mainDir)}: ${it.value.trim()}" }
                .toList()
        }
        assertTrue(
            "these reach logcat outside AppLog's release gate (#3916):\n" +
                violations.joinToString("\n"),
            violations.isEmpty(),
        )
    }

    @Test
    fun `the app installs the third-party logcat policy at startup`() {
        // OkHttp (java.util.logging) and the Linphone SDK write to logcat on their own;
        // AppLog.init() is what silences them in release, before any core is created.
        val src = File(mainDir, "java/org/llamenos/hotline/LlamenosApp.kt").readText()
        assertTrue("LlamenosApp.onCreate must call AppLog.init()", src.contains("AppLog.init()"))
    }
}

package org.llamenos.hotline

import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Guard for #3916 (release logcat decision): app code never calls `android.util.Log`
 * directly — in any spelling (`Log.x`, `Log.println`, `Log::x`, fully qualified, or a
 * wildcard import) — never writes a stack trace or stdout/stderr to logcat, and never
 * passes a DYNAMIC message to [org.llamenos.hotline.logging.AppLog]. Every log call goes
 * through AppLog, the one place that enforces what a release build may log: fixed text,
 * exception class names and HTTP status codes only.
 *
 * Reads the real main sources, not a mock. A new direct `Log` call, a stdout/stderr write,
 * or an interpolated/concatenated AppLog message anywhere in main fails here until it is
 * routed through AppLog with fixed text. Test sources (test/, androidTest/) are not shipped
 * in the release APK and are out of scope.
 *
 * The detectors are pure functions over source text so [every forbidden form is caught]
 * can prove each one is detected — a guard is only evidence once it has been shown to go
 * red on the exact forms it exists to stop.
 */
class ReleaseLogcatGuardTest {

    private val mainDir: File = listOf(File("src/main"), File("app/src/main"))
        .firstOrNull { it.isDirectory }
        ?: error("cannot find src/main from ${File(".").absolutePath}")

    private val sources: List<File> =
        mainDir.walkTopDown().filter { it.isFile && it.extension == "kt" }.toList()

    // ── Detectors (pure, over source text) ──────────────────────────────────────────

    /** Direct `android.util.Log` use in any spelling: qualified calls (incl. println),
     *  method references (`Log::w`), fully-qualified names, and wildcard imports. */
    private fun directLogViolations(text: String): List<String> {
        val patterns = listOf(
            Regex("""android\.util\.Log"""),
            Regex("""\bLog\s*\.\s*(v|d|i|w|e|wtf|println)\s*\("""),
            Regex("""\bLog\s*::\s*(v|d|i|w|e|wtf|println)\b"""),
        )
        return patterns.flatMap { re -> re.findAll(text).map { it.value.trim() }.toList() }
    }

    /** Stack traces and stdout/stderr writes, which Android redirects to logcat:
     *  no-arg `printStackTrace()` (bare or dotted, incl. inside `with(e) { … }`),
     *  `printStackTrace(System.err/out)`, `System.out/err.print…`, and bare Kotlin
     *  `println(…)` / `print(…)`. A `printStackTrace(writer)` to a file is NOT a logcat
     *  write and is left alone (CrashReporter's private crash file). */
    private fun stackTraceStdoutViolations(text: String): List<String> {
        val patterns = listOf(
            Regex("""printStackTrace\s*\(\s*\)"""),
            Regex("""printStackTrace\s*\(\s*System\s*\.\s*(err|out)\s*\)"""),
            Regex("""System\s*\.\s*(out|err)\s*\.\s*print"""),
            Regex("""(?<![\w.])println\s*\("""),
            Regex("""(?<![\w.])print\s*\("""),
        )
        return patterns.flatMap { re -> re.findAll(text).map { it.value.trim() }.toList() }
    }

    /** F3: an AppLog call whose `message` argument is not FIXED TEXT — interpolation
     *  (`"$id failed"`), concatenation (`"hub " + id`), or a bare expression. The message
     *  is the second positional argument (or a named `message =`); `detail`/`cause` may be
     *  dynamic and are not checked here. */
    private fun dynamicMessageViolations(text: String): List<String> {
        val src = stripComments(text)
        val out = mutableListOf<String>()
        for (m in Regex("""AppLog\s*\.\s*[diwe]\s*\(""").findAll(src)) {
            val open = src.indexOf('(', m.range.first)
            val close = matchParen(src, open)
            if (close < 0) continue
            val args = topLevelArgs(src.substring(open + 1, close))
            val named = args.firstOrNull {
                val t = it.trim(); t.startsWith("message=") || t.startsWith("message =")
            }
            val message = if (named != null) named.substringAfter('=').trim() else args.getOrNull(1)?.trim()
            if (message == null || !isFixedText(message)) {
                out += "${m.value.trim()}… message=${message ?: "(missing)"}"
            }
        }
        return out
    }

    /** A single string literal with no interpolation (`$`) — fixed text. */
    private fun isFixedText(arg: String): Boolean {
        val a = arg.trim()
        if (a.startsWith("\"\"\"")) {
            val end = a.indexOf("\"\"\"", 3)
            return end == a.length - 3 && !a.contains('$')
        }
        if (!a.startsWith('"')) return false
        // Must be ONE literal spanning the whole argument, with no `$` and no trailing `+ …`.
        var i = 1
        while (i < a.length) {
            val c = a[i]
            if (c == '\\') { i += 2; continue }
            if (c == '$') return false
            if (c == '"') return i == a.length - 1
            i += 1
        }
        return false
    }

    /** Index of the `)` matching the `(` at [open], skipping string literals; -1 if unbalanced. */
    private fun matchParen(src: String, open: Int): Int {
        var depth = 0
        var i = open
        while (i < src.length) {
            val c = src[i]
            if (c == '"') {
                i = if (src.startsWith("\"\"\"", i)) {
                    val e = src.indexOf("\"\"\"", i + 3); if (e < 0) src.length else e + 3
                } else {
                    var j = i + 1
                    while (j < src.length && src[j] != '"') j += if (src[j] == '\\') 2 else 1
                    j + 1
                }
                continue
            }
            if (c == '(') depth += 1
            else if (c == ')') { depth -= 1; if (depth == 0) return i }
            i += 1
        }
        return -1
    }

    /** Split an argument list on top-level commas, respecting nested brackets and strings. */
    private fun topLevelArgs(argText: String): List<String> {
        val args = mutableListOf<String>()
        val sb = StringBuilder()
        var depth = 0
        var i = 0
        while (i < argText.length) {
            val c = argText[i]
            if (c == '"') {
                val end = if (argText.startsWith("\"\"\"", i)) {
                    val e = argText.indexOf("\"\"\"", i + 3); if (e < 0) argText.length else e + 3
                } else {
                    var j = i + 1
                    while (j < argText.length && argText[j] != '"') j += if (argText[j] == '\\') 2 else 1
                    j + 1
                }
                sb.append(argText, i, end); i = end; continue
            }
            when (c) {
                '(', '[', '{' -> depth += 1
                ')', ']', '}' -> depth -= 1
                ',' -> if (depth == 0) { args += sb.toString(); sb.setLength(0); i += 1; continue }
            }
            sb.append(c); i += 1
        }
        if (sb.isNotBlank()) args += sb.toString()
        return args
    }

    /** Blank // and /* */ comments, keeping string literals and line structure intact, so a
     *  comment that mentions an AppLog call or a `$` is not read as code. */
    private fun stripComments(src: String): String {
        val out = StringBuilder()
        var i = 0
        while (i < src.length) {
            val c = src[i]
            val d = src.getOrNull(i + 1)
            when {
                c == '"' -> {
                    val end = if (src.startsWith("\"\"\"", i)) {
                        val e = src.indexOf("\"\"\"", i + 3); if (e < 0) src.length else e + 3
                    } else {
                        var j = i + 1
                        while (j < src.length && src[j] != '"') j += if (src[j] == '\\') 2 else 1
                        j + 1
                    }
                    out.append(src, i, end); i = end
                }
                c == '/' && d == '/' -> { while (i < src.length && src[i] != '\n') i += 1 }
                c == '/' && d == '*' -> {
                    i += 2
                    while (i < src.length && !(src[i] == '*' && src.getOrNull(i + 1) == '/')) {
                        if (src[i] == '\n') out.append('\n'); i += 1
                    }
                    i += 2
                }
                else -> { out.append(c); i += 1 }
            }
        }
        return out.toString()
    }

    // ── Real-source gates ───────────────────────────────────────────────────────────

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
            directLogViolations(file.readText()).map { "${file.relativeTo(mainDir)}: $it" }
        }
        assertTrue(
            "route these through org.llamenos.hotline.logging.AppLog (#3916):\n" +
                violations.joinToString("\n"),
            violations.isEmpty(),
        )
    }

    @Test
    fun `no main source prints a stack trace or writes to stdout or stderr`() {
        val violations = sources.flatMap { file ->
            stackTraceStdoutViolations(file.readText()).map { "${file.relativeTo(mainDir)}: $it" }
        }
        assertTrue(
            "these reach logcat outside AppLog's release gate (#3916):\n" +
                violations.joinToString("\n"),
            violations.isEmpty(),
        )
    }

    @Test
    fun `no AppLog call passes a dynamic message`() {
        val violations = sources.flatMap { file ->
            dynamicMessageViolations(file.readText()).map { "${file.relativeTo(mainDir)}: $it" }
        }
        assertTrue(
            "AppLog's message must be FIXED TEXT; move ids/counts/server text to `detail` (#3916, F3):\n" +
                violations.joinToString("\n"),
            violations.isEmpty(),
        )
    }

    @Test
    fun `the app installs the third-party logcat policy at startup`() {
        val src = File(mainDir, "java/org/llamenos/hotline/LlamenosApp.kt").readText()
        assertTrue("LlamenosApp.onCreate must call AppLog.init()", src.contains("AppLog.init()"))
    }

    // ── Detector regression: every forbidden form MUST be caught (F3, F4) ────────────

    @Test
    fun `every forbidden form is caught`() {
        // F4: direct Log spellings the old guard missed.
        val logForms = listOf(
            """Log.println(Log.INFO, "t", "m")""",
            """Log.w("t", "m")""",
            """Log::w""",
            """android.util.Log.e("t", "m")""",
            """import android.util.Log.*""",
        )
        for (form in logForms) {
            assertTrue("guard must catch direct-Log form: $form", directLogViolations(form).isNotEmpty())
        }

        // F4: stack-trace / stdout forms the old guard missed.
        val traceForms = listOf(
            """println("leak")""",
            """print("leak")""",
            """e.printStackTrace(System.err)""",
            """with(e) { printStackTrace() }""",
            """e.printStackTrace()""",
            """System.err.println("leak")""",
        )
        for (form in traceForms) {
            assertTrue("guard must catch stack-trace/stdout form: $form", stackTraceStdoutViolations(form).isNotEmpty())
        }

        // F3: dynamic AppLog messages.
        val dynamicForms = listOf(
            """AppLog.w(TAG, "${'$'}what failed", cause = e)""",
            """AppLog.w(TAG, "hub " + id)""",
            """AppLog.w(TAG, someVariable)""",
            """AppLog.e(TAG, "id=${'$'}hubId")""",
        )
        for (form in dynamicForms) {
            assertTrue("guard must catch dynamic message: $form", dynamicMessageViolations(form).isNotEmpty())
        }

        // The legitimate shapes must NOT be flagged (no false positives that would block real code).
        assertTrue(stackTraceStdoutViolations("""throwable.printStackTrace(pw)""").isEmpty())
        assertTrue(stackTraceStdoutViolations("""pw.println("line")""").isEmpty())
        assertTrue(stackTraceStdoutViolations("""Log.println(priority, tag, message)""").isEmpty())
        assertTrue(dynamicMessageViolations("""AppLog.w(TAG, "hub key unreadable", detail = "hub=${'$'}hubId", cause = e)""").isEmpty())
        assertTrue(dynamicMessageViolations("""AppLog.i(TAG, "SIP TLS trust anchor installed", detail = "${'$'}{pem.length} bytes")""").isEmpty())
        assertTrue(dynamicMessageViolations("""AppLog.e("WebSocketService", "Relay auth failed", detail = obj["message"]?.jsonPrimitive?.content)""").isEmpty())
        // A comment mentioning a dynamic call is not code.
        assertTrue(dynamicMessageViolations("""// AppLog.w(TAG, "${'$'}what failed")""").isEmpty())
    }
}

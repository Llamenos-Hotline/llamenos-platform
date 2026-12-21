package org.llamenos.hotline

import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Guard for #3916 (release logcat decision): app code never calls `android.util.Log`
 * directly — in any spelling (`Log.x`, `Log.println`, `Log::x`, fully qualified, or a
 * wildcard import) — never writes a stack trace or stdout/stderr to logcat, names
 * [org.llamenos.hotline.logging.AppLog] only to call it, and never passes it a DYNAMIC tag
 * or message. Every log call goes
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
     *  `printStackTrace(System.err/out)`, `System.out/err.print…`, and Kotlin's
     *  `println(…)` / `print(…)`, bare or as `kotlin.io.…` (imports included). A `printStackTrace(writer)` to a file is NOT a logcat
     *  write and is left alone (CrashReporter's private crash file). */
    private fun stackTraceStdoutViolations(text: String): List<String> {
        val patterns = listOf(
            Regex("""printStackTrace\s*\(\s*\)"""),
            Regex("""printStackTrace\s*\(\s*System\s*\.\s*(err|out)\s*\)"""),
            Regex("""System\s*\.\s*(out|err)\s*\.\s*print"""),
            Regex("""(?<![\w.])println\s*\("""),
            Regex("""(?<![\w.])print\s*\("""),
            Regex("""kotlin\s*\.\s*io\s*\.\s*print"""),
        )
        return patterns.flatMap { re -> re.findAll(text).map { it.value.trim() }.toList() }
    }

    /** AppLog named anywhere but in a direct call: an import alias or member import,
     *  `with(AppLog) { … }`, `AppLog::w`, or the object passed or stored. The argument checks
     *  below only see `AppLog.x(…)`, so no other way in may exist. */
    private fun indirectAppLogViolations(text: String): List<String> {
        val code = codeOnly(text)
        val imports = Regex("""(?m)^\s*import\s+\S*\bAppLog\b(\s+as\s+\w+|\.[\w*]+).*$""")
            .findAll(code).map { it.value.trim() }
        val body = code.lines().filterNot { it.trimStart().startsWith("import ") }.joinToString("\n")
        val uses = Regex("""\bAppLog\b(?!\s*\.\s*(?:d|i|w|e|init)\s*\()[^\n]*""")
            .findAll(body).map { it.value.trim() }
        return (imports + uses).toList()
    }

    /** An AppLog call whose `tag` or `message` is not FIXED TEXT — interpolation
     *  (`"$id failed"`), concatenation (`"hub " + id`), or a bare expression. Each is its
     *  positional argument (tag first, message second) or a named one; `detail`/`cause` may
     *  be dynamic and are not checked. A tag may also be a `TAG` constant, which
     *  [tagDeclarationViolations] holds to fixed text. */
    private fun dynamicArgumentViolations(text: String): List<String> {
        val src = stripComments(text)
        val out = mutableListOf<String>()
        for (m in Regex("""AppLog\s*\.\s*[diwe]\s*\(""").findAll(src)) {
            val open = src.indexOf('(', m.range.first)
            val close = matchParen(src, open)
            if (close < 0) {
                out += "${m.value.trim()}… (unbalanced call)"
                continue
            }
            val args = topLevelArgs(src.substring(open + 1, close))
            fun argument(name: String, position: Int): String? {
                val named = Regex("""^\s*$name\s*=(?!=)""")
                return args.firstOrNull { named.containsMatchIn(it) }?.substringAfter('=')?.trim()
                    ?: args.getOrNull(position)?.trim()
            }
            val tag = argument("tag", 0)
            if (tag == null || !(tag == "TAG" || isFixedText(tag))) {
                out += "${m.value.trim()}… tag=${tag ?: "(missing)"}"
            }
            val message = argument("message", 1)
            if (message == null || !isFixedText(message)) {
                out += "${m.value.trim()}… message=${message ?: "(missing)"}"
            }
        }
        return out
    }

    /** A `TAG` that is anything but a `const val` holding a literal. */
    private fun tagDeclarationViolations(text: String): List<String> {
        val src = stripComments(text)
        val constant = Regex("""const\s+val\s+TAG\s*(:\s*String\s*)?=\s*"[^"$\\\n]*"[ \t]*(?![ \t]*[+.])""")
        return Regex("""\b(va[lr]\s+TAG\b|TAG\s*:)[^\n]*""").findAll(src)
            .filterNot { declaration ->
                constant.findAll(src).any { declaration.range.first in it.range }
            }
            .map { it.value.trim() }
            .toList()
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

    /** End (exclusive) of the string or char literal opening at [start], so that a quote or
     *  bracket inside one is never read as code — including inside a `${…}` template. */
    private fun literalEnd(src: String, start: Int): Int {
        val quote = if (src.startsWith("\"\"\"", start)) "\"\"\"" else src[start].toString()
        val raw = quote.length == 3
        var i = start + quote.length
        while (i < src.length) {
            when {
                !raw && src[i] == '\\' -> i += 2
                quote != "'" && src.startsWith("\${", i) -> {
                    var depth = 1
                    i += 2
                    while (i < src.length && depth > 0) {
                        val c = src[i]
                        if (c == '"' || c == '\'') {
                            i = literalEnd(src, i)
                        } else {
                            if (c == '{') depth += 1 else if (c == '}') depth -= 1
                            i += 1
                        }
                    }
                }
                src.startsWith(quote, i) -> return i + quote.length
                else -> i += 1
            }
        }
        return src.length
    }

    private fun opensLiteral(c: Char): Boolean = c == '"' || c == '\''

    /** Index of the `)` matching the `(` at [open], skipping literals; -1 if unbalanced. */
    private fun matchParen(src: String, open: Int): Int {
        var depth = 0
        var i = open
        while (i < src.length) {
            val c = src[i]
            if (opensLiteral(c)) {
                i = literalEnd(src, i)
                continue
            }
            if (c == '(') depth += 1
            else if (c == ')') { depth -= 1; if (depth == 0) return i }
            i += 1
        }
        return -1
    }

    /** Split an argument list on top-level commas, respecting nested brackets and literals. */
    private fun topLevelArgs(argText: String): List<String> {
        val args = mutableListOf<String>()
        val sb = StringBuilder()
        var depth = 0
        var i = 0
        while (i < argText.length) {
            val c = argText[i]
            if (opensLiteral(c)) {
                val end = literalEnd(argText, i)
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

    /** Blank // and /* */ comments, keeping literals and line structure intact, so a comment
     *  that mentions an AppLog call or a `$` is not read as code. With [blankLiterals],
     *  literals become `""`, leaving code alone. */
    private fun stripComments(src: String, blankLiterals: Boolean = false): String {
        val out = StringBuilder()
        var i = 0
        while (i < src.length) {
            val c = src[i]
            val d = src.getOrNull(i + 1)
            when {
                opensLiteral(c) -> {
                    val end = literalEnd(src, i)
                    if (blankLiterals) out.append("\"\"") else out.append(src, i, end)
                    i = end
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

    private fun codeOnly(src: String): String = stripComments(src, blankLiterals = true)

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
    fun `main sources name AppLog only to call it`() {
        val violations = sources.filter { it.name != "AppLog.kt" }.flatMap { file ->
            indirectAppLogViolations(file.readText()).map { "${file.relativeTo(mainDir)}: $it" }
        }
        assertTrue(
            "call AppLog.d/i/w/e directly, so its arguments can be checked (#3916):\n" +
                violations.joinToString("\n"),
            violations.isEmpty(),
        )
    }

    @Test
    fun `no AppLog call passes a dynamic tag or message`() {
        val violations = sources.flatMap { file ->
            (dynamicArgumentViolations(file.readText()) + tagDeclarationViolations(file.readText()))
                .map { "${file.relativeTo(mainDir)}: $it" }
        }
        assertTrue(
            "AppLog's tag and message must be FIXED TEXT; move ids/counts/server text to `detail` (#3916):\n" +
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
            """kotlin.io.println("leak")""",
            """import kotlin.io.println as say""",
        )
        for (form in traceForms) {
            assertTrue("guard must catch stack-trace/stdout form: $form", stackTraceStdoutViolations(form).isNotEmpty())
        }

        val indirectForms = listOf(
            """import org.llamenos.hotline.logging.AppLog as L""",
            """import org.llamenos.hotline.logging.AppLog.w""",
            """with(AppLog) { w("t", "m") }""",
            """ids.forEach(AppLog::w)""",
            """val logger = AppLog""",
            """AppLog.run { w("t", id) }""",
        )
        for (form in indirectForms) {
            assertTrue("guard must catch indirect AppLog use: $form", indirectAppLogViolations(form).isNotEmpty())
        }

        // Dynamic AppLog tags and messages.
        val dynamicForms = listOf(
            """AppLog.w(TAG, "${'$'}what failed", cause = e)""",
            """AppLog.w(TAG, "hub " + id)""",
            """AppLog.w(TAG, someVariable)""",
            """AppLog.e(TAG, "id=${'$'}hubId")""",
            """AppLog.w("hub-${'$'}hubId", "failed")""",
            """AppLog.w(hubId, "failed")""",
            """AppLog.w(message = "failed", tag = hubId)""",
            // A quote in a char literal must not hide the call that follows it.
            """val q = '"'; AppLog.w(TAG, "id=${'$'}id")""",
        )
        for (form in dynamicForms) {
            assertTrue("guard must catch dynamic argument: $form", dynamicArgumentViolations(form).isNotEmpty())
        }

        for (form in listOf("""val TAG = "hub-${'$'}id"""", """const val TAG = "a" + B""", """fun f(TAG: String)""")) {
            assertTrue("guard must catch non-constant TAG: $form", tagDeclarationViolations(form).isNotEmpty())
        }

        // The legitimate shapes must NOT be flagged (no false positives that would block real code).
        assertTrue(stackTraceStdoutViolations("""throwable.printStackTrace(pw)""").isEmpty())
        assertTrue(stackTraceStdoutViolations("""pw.println("line")""").isEmpty())
        assertTrue(stackTraceStdoutViolations("""Log.println(priority, tag, message)""").isEmpty())
        assertTrue(dynamicArgumentViolations("""AppLog.w(TAG, "hub key unreadable", detail = "hub=${'$'}hubId", cause = e)""").isEmpty())
        assertTrue(dynamicArgumentViolations("""AppLog.i(TAG, "SIP TLS trust anchor installed", detail = "${'$'}{pem.length} bytes")""").isEmpty())
        assertTrue(dynamicArgumentViolations("""AppLog.e("WebSocketService", "Relay auth failed", detail = obj["message"]?.jsonPrimitive?.content)""").isEmpty())
        assertTrue(dynamicArgumentViolations("""AppLog.w(TAG, "failed", detail = "${'$'}{obj["id"]}, ${'$'}n")""").isEmpty())
        assertTrue(dynamicArgumentViolations("""val q = '"'; AppLog.w(TAG, "failed", detail = "a)")""").isEmpty())
        assertTrue(indirectAppLogViolations("""import org.llamenos.hotline.logging.AppLog
            |// with(AppLog) is not allowed
            |fun f() { AppLog.init(); AppLog.w(TAG, "AppLog failed") }""".trimMargin()).isEmpty())
        assertTrue(tagDeclarationViolations("""private const val TAG = "LinphoneService" """).isEmpty())
        // A comment mentioning a dynamic call is not code.
        assertTrue(dynamicArgumentViolations("""// AppLog.w(TAG, "${'$'}what failed")""").isEmpty())
    }
}

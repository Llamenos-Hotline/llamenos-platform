package org.llamenos.hotline.ui.components

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Guards the clipboard boundary (#3169): the app writes the system clipboard in exactly
 * one place, [SensitiveClipboard], which marks the clip sensitive and expires it. A copy
 * button written the obvious way (`LocalClipboardManager.setText`) is a clip that syncs
 * to other devices and never expires, so this fails on it. Static reads of the real
 * sources: the property under test lives in the files themselves.
 */
class ClipboardBoundaryTest {

    private val mainSources = File("src/main/java").also {
        check(it.isDirectory) { "expected to run from the app module, not ${File(".").absoluteFile}" }
    }

    private fun sources(): List<File> =
        mainSources.walkTopDown().filter { it.isFile && it.extension == "kt" }.toList()

    /** The code of a file with comments removed, so prose naming an API is not a use of it. */
    private fun code(file: File): String =
        file.readText()
            .replace(Regex("/\\*[\\s\\S]*?\\*/"), "")
            .replace(Regex("(^|[^:])//.*$", RegexOption.MULTILINE), "$1")

    private val directWrites = listOf(
        "LocalClipboardManager" to Regex("""\bLocalClipboardManager\b"""),
        "ClipboardManager.setText" to Regex("""\.setText\s*\("""),
        "setPrimaryClip" to Regex("""\bsetPrimaryClip\b"""),
        "clearPrimaryClip" to Regex("""\bclearPrimaryClip\b"""),
        "ClipboardManager service" to Regex("""\bClipboardManager\b"""),
    )

    @Test
    fun `scans the real source tree`() {
        val names = sources().map { it.name }
        assertTrue(sources().size > 100)
        assertTrue("SensitiveClipboard.kt" in names)
    }

    @Test
    fun `no source writes the clipboard outside the helper`() {
        for ((name, pattern) in directWrites) {
            val offenders = sources()
                .filter { it.name != "SensitiveClipboard.kt" && pattern.containsMatchIn(code(it)) }
                .map { it.name }
            assertEquals("direct clipboard write ($name) outside SensitiveClipboard.kt", emptyList<String>(), offenders)
        }
    }

    @Test
    fun `the helper marks every clip sensitive`() {
        val helper = code(File(mainSources, "org/llamenos/hotline/ui/components/SensitiveClipboard.kt"))
        assertTrue(helper.contains("ClipDescription.EXTRA_IS_SENSITIVE"))
    }
}

package org.llamenos.hotline.ui.components

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Guard for #3217: no text field exists outside [PrivateOutlinedTextField].
 *
 * Reads the real sources. A raw `OutlinedTextField(...)`, `TextField(...)`, `BasicTextField(...)`
 * (or the secure/search variants) anywhere but the wrapper file would send what a volunteer
 * types to a keyboard that is free to learn from it, so the build fails until it goes through
 * the wrapper. Add a wrapper for a new kind of field to `PrivateTextField.kt`; never allow-list
 * a call site here.
 */
class PrivateTextFieldGuardTest {

    private val mainDir: File = listOf(File("src/main"), File("app/src/main"))
        .firstOrNull { File(it, "AndroidManifest.xml").isFile }
        ?: error("cannot find src/main from ${File(".").absolutePath}")

    private val sources: List<File> =
        mainDir.walkTopDown().filter { it.isFile && it.extension == "kt" }.toList()

    private val wrapper = "PrivateTextField.kt"

    /**
     * A call, not a mention: `Name(` with no letter before it, so `PrivateOutlinedTextField(` is not
     * a hit. `SearchBarDefaults.InputField(` is a text field too, and `.InputField(` has a dot before
     * it, so it is matched as the qualified name.
     */
    private val rawCall = Regex("""(?<![A-Za-z0-9_])(OutlinedTextField|TextField|BasicTextField|BasicSecureTextField|SecureTextField|OutlinedSecureTextField|SearchBar|DockedSearchBar|ExpandedFullScreenSearchBar|AppBarWithSearch|SearchBarDefaults\s*\.\s*InputField|EditText|AppCompatEditText|TextInputEditText|AutoCompleteTextView)\s*\(""")

    /** Importing a raw field under another name would let a call dodge [rawCall]. */
    private val rawAlias = Regex("""import\s+[\w.]*\.(OutlinedTextField|TextField|BasicTextField|BasicSecureTextField|SecureTextField|OutlinedSecureTextField|EditText|AppCompatEditText|TextInputEditText|AutoCompleteTextView)\s+as\s+\w+""")

    private fun stripCommentsAndStrings(src: String): String =
        src.replace(Regex("""/\*.*?\*/""", RegexOption.DOT_MATCHES_ALL), "")
            .lines().joinToString("\n") { it.replace(Regex("""//.*$"""), "") }

    @Test
    fun `the scan sees the sources and the wrapper`() {
        assertTrue("found only ${sources.size} sources", sources.size > 100)
        assertTrue(sources.any { it.name == wrapper })
    }

    @Test
    fun `no raw text field is called outside the wrapper`() {
        val offenders = sources.filter { it.name != wrapper }.flatMap { file ->
            val src = stripCommentsAndStrings(file.readText())
            rawCall.findAll(src).map { "${file.relativeTo(mainDir)}: ${it.groupValues[1].replace(Regex("""\s+"""), "")}(" }.toList() +
                rawAlias.findAll(src).map { "${file.relativeTo(mainDir)}: aliased import of ${it.groupValues[1]}" }.toList()
        }
        assertEquals("raw text fields must go through PrivateTextField.kt", emptyList<String>(), offenders)
    }

    @Test
    fun `the wrapper is the one place that calls the raw field, inside the interceptor`() {
        val src = stripCommentsAndStrings(File(mainDir, "java/org/llamenos/hotline/ui/components/$wrapper").readText())
        assertTrue("wrapper must call PrivateTextInput { ... }", Regex("""PrivateTextInput\s*\{""").containsMatchIn(src))
        assertTrue("wrapper must set the learning flag", src.contains("IME_FLAG_NO_PERSONALIZED_LEARNING"))
        assertTrue("wrapper must ask for no microphone", src.contains("NO_MICROPHONE"))
        assertTrue("wrapper must use InterceptPlatformTextInput", src.contains("InterceptPlatformTextInput("))
    }

    @Test
    fun `the guard's own pattern catches what it should`() {
        assertTrue(rawCall.containsMatchIn("    OutlinedTextField(\n value"))
        assertTrue(rawCall.containsMatchIn("TextField (value"))
        assertTrue(rawCall.containsMatchIn("BasicTextField("))
        assertTrue(rawCall.containsMatchIn("SearchBarDefaults.InputField("))
        assertTrue(rawCall.containsMatchIn("AndroidView(factory = { EditText(it) })"))
        assertTrue(rawAlias.containsMatchIn("import androidx.compose.material3.OutlinedTextField as Raw"))
        assertTrue(!rawCall.containsMatchIn("PrivateOutlinedTextField("))
        assertTrue(!rawAlias.containsMatchIn("import androidx.compose.material3.OutlinedTextFieldDefaults"))
    }
}

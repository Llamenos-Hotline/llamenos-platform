package org.llamenos.hotline

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Guard for #3167: no Activity may exist that renders without capture protection.
 *
 * Reads the real manifest and sources, not a mock. A new `<activity>` in the manifest, or a
 * new Activity subclass anywhere in main sources, fails here until it applies
 * [CaptureProtection] — the per-screen opt-in that caused #2164 cannot come back unnoticed.
 */
class CaptureProtectionGuardTest {

    private val mainDir: File = listOf(File("src/main"), File("app/src/main"))
        .firstOrNull { File(it, "AndroidManifest.xml").isFile }
        ?: error("cannot find src/main from ${File(".").absolutePath}")

    private val sources: List<File> =
        mainDir.walkTopDown().filter { it.isFile && it.extension == "kt" }.toList()

    private fun declaredActivityClassNames(): List<String> {
        val manifest = File(mainDir, "AndroidManifest.xml").readText()
        return Regex("""<activity\b[^>]*?android:name="([^"]+)"""", RegexOption.DOT_MATCHES_ALL)
            .findAll(manifest).map { it.groupValues[1].substringAfterLast('.') }.toList()
    }

    private fun sourceDeclaring(className: String): File =
        sources.singleOrNull { Regex("""\bclass\s+$className\b""").containsMatchIn(it.readText()) }
            ?: error("no unique source declares class $className")

    @Test
    fun `the manifest declares the activities this guard knows about`() {
        // A new Activity must be added here consciously — and then pass the next test.
        assertEquals(
            listOf("MainActivity", "CallNotificationTapActivity", "DeepLinkActivity").sorted(),
            declaredActivityClassNames().sorted(),
        )
    }

    @Test
    fun `every declared activity applies capture protection in onCreate`() {
        for (name in declaredActivityClassNames()) {
            val src = sourceDeclaring(name).readText()
            assertTrue(
                "$name must call CaptureProtection.apply(this)",
                src.contains("CaptureProtection.apply(this)"),
            )
        }
    }

    @Test
    fun `every Activity subclass in main sources is a declared activity`() {
        val declared = declaredActivityClassNames().toSet()
        val subclasses = sources.flatMap { file ->
            Regex("""\bclass\s+(\w+)\s*(?:\([^)]*\))?\s*:\s*(?:ComponentActivity|FragmentActivity|AppCompatActivity|Activity)\(""")
                .findAll(file.readText()).map { it.groupValues[1] }.toList()
        }
        assertTrue("found no Activity subclasses — the pattern is broken", subclasses.isNotEmpty())
        for (name in subclasses) {
            assertTrue("$name is an Activity that is not declared/guarded", name in declared)
        }
    }

    @Test
    fun `main activity also hides its Recents snapshot`() {
        val src = File(mainDir, "java/org/llamenos/hotline/CaptureProtection.kt").readText()
        assertTrue(src.contains("setRecentsScreenshotEnabled(false)"))
    }

    @Test
    fun `FLAG_SECURE is only ever set by CaptureProtection and never cleared`() {
        for (file in sources) {
            val src = file.readText()
            if (file.name == "CaptureProtection.kt") {
                assertFalse("CaptureProtection must never clear the flag", src.contains("clearFlags"))
                continue
            }
            assertFalse(
                "${file.name} touches FLAG_SECURE; route it through CaptureProtection",
                src.contains("FLAG_SECURE"),
            )
        }
    }
}

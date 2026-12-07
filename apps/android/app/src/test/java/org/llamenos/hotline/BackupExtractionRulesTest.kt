package org.llamenos.hotline

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element
import org.w3c.dom.Node
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/**
 * Guard for #2167: neither cloud backup nor device-to-device transfer may copy any app data.
 *
 * `android:allowBackup="false"` alone does NOT stop device transfer on Android 12+ (API 31+) —
 * the plaintext crash logs and settings under the private data directory would be migrated to
 * the next phone. The manifest must therefore reference extraction rules that exclude every
 * domain for both `cloud-backup` and `device-transfer`, plus a legacy full-backup-content file
 * for API <= 30. Reads the real manifest and resource files, not a mock.
 */
class BackupExtractionRulesTest {

    private val mainDir: File = listOf(File("src/main"), File("app/src/main"))
        .firstOrNull { File(it, "AndroidManifest.xml").isFile }
        ?: error("cannot find src/main from ${File(".").absolutePath}")

    /** Every storage domain a backup or transfer can draw from. */
    private val allDomains = setOf(
        "root", "file", "database", "sharedpref", "external", "device_root", "device_file",
    )

    private fun parse(file: File): Element {
        assertTrue("${file.path} must exist", file.isFile)
        val factory = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }
        return factory.newDocumentBuilder().parse(file).documentElement
    }

    private fun applicationAttr(name: String): String? {
        val application = parse(File(mainDir, "AndroidManifest.xml"))
            .getElementsByTagName("application").item(0) as Element
        val value = application.getAttributeNS("http://schemas.android.com/apk/res/android", name)
        return value.ifEmpty { null }
    }

    private fun resourceFile(reference: String?, attr: String): File {
        assertNotNull("<application> must declare android:$attr", reference)
        assertTrue("android:$attr must reference an @xml/ resource, was $reference", reference!!.startsWith("@xml/"))
        return File(mainDir, "res/xml/${reference.removePrefix("@xml/")}.xml")
    }

    private fun children(parent: Element): List<Element> =
        (0 until parent.childNodes.length).map { parent.childNodes.item(it) }
            .filter { it.nodeType == Node.ELEMENT_NODE }.map { it as Element }

    /** Asserts [section] holds only `<exclude path=".">` rules and that they cover every domain. */
    private fun assertExcludesEverything(section: Element) {
        val rules = children(section)
        assertTrue("<${section.tagName}> must not contain <include> rules: ${rules.map { it.tagName }}",
            rules.all { it.tagName == "exclude" })
        val excluded = rules.filter { it.getAttribute("path") == "." }
            .map { it.getAttribute("domain") }.toSet()
        assertEquals("<${section.tagName}> must exclude every domain with path=\".\"", allDomains, excluded)
    }

    @Test
    fun `the application opts out of backup`() {
        assertEquals("false", applicationAttr("allowBackup"))
    }

    @Test
    fun `data extraction rules exclude every domain from cloud backup and device transfer`() {
        val rules = parse(resourceFile(applicationAttr("dataExtractionRules"), "dataExtractionRules"))
        assertEquals("data-extraction-rules", rules.tagName)
        val sections = children(rules)
        assertEquals(
            "both sections must be declared, and nothing else",
            setOf("cloud-backup", "device-transfer"),
            sections.map { it.tagName }.toSet(),
        )
        assertEquals("each section must appear exactly once", 2, sections.size)
        sections.forEach { assertExcludesEverything(it) }
    }

    @Test
    fun `legacy full backup content excludes every domain for API 30 and below`() {
        val rules = parse(resourceFile(applicationAttr("fullBackupContent"), "fullBackupContent"))
        assertEquals("full-backup-content", rules.tagName)
        assertExcludesEverything(rules)
    }
}

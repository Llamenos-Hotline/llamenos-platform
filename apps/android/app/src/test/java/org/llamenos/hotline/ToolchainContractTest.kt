package org.llamenos.hotline

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class ToolchainContractTest {
    private val repoRoot = generateSequence(File(".").absoluteFile) { it.parentFile }
        .firstOrNull { File(it, "apps/android/gradle/libs.versions.toml").isFile }
        ?: error("cannot find repository root from ${File(".").absolutePath}")
    private val androidDir = File(repoRoot, "apps/android")
    private val catalog = File(androidDir, "gradle/libs.versions.toml").readText()
    private val wrapper = File(androidDir, "gradle/wrapper/gradle-wrapper.properties").readText()
    private val buildScript = File(androidDir, "app/build.gradle.kts").readText()
    private val gradleProperties = File(androidDir, "gradle.properties").readText()

    @Test
    fun `AGP and Kotlin use the compatible toolchain selected for issue 3841`() {
        assertEquals("9.5.3", catalog.version("agp"))
        assertEquals("2.5.0", catalog.version("kotlin"))
        assertEquals("2.3.16", catalog.version("ksp"))
        assertEquals("2.61", catalog.version("hilt"))
    }

    @Test
    fun `the Gradle wrapper distribution has its official checksum pinned`() {
        assertTrue(wrapper.contains("distributionUrl=https\\://services.gradle.org/distributions/gradle-9.9.4-bin.zip"))
        assertTrue(
            wrapper.contains(
                "distributionSha256Sum=b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b",
            ),
        )
    }

    @Test
    fun `build scripts keep every Gradle warning visible and avoid deprecated source set mutation`() {
        assertTrue(gradleProperties.lineSequence().any { it == "org.gradle.warning.mode=all" })
        assertFalse(
            "srcDir(...) is deprecated; add to the source set's directories instead",
            Regex("""\b(?:kotlin|resources)\.srcDir\(""").containsMatchIn(buildScript),
        )
        assertFalse(gradleProperties.contains("org.gradle.warning.mode=none"))
        assertFalse(buildScript.contains("by tasks.registering"))
        assertFalse(buildScript.contains("project.properties"))
    }

    @Test
    fun `release configuration has no wall clock input and keeps native variants separate`() {
        val scripts = listOf(File(androidDir, "build.gradle.kts"), File(androidDir, "settings.gradle.kts"))
            .plus(File(androidDir, "app/build.gradle.kts"))
            .joinToString("\n") { it.readText() }
        assertFalse(
            Regex("""System\.currentTimeMillis|Instant\.now\s*\(|BUILD_TIMESTAMP|buildTimestamp""").containsMatchIn(scripts),
        )
        assertTrue(Regex("""versionName\s*=\s*"[0-9]+\.[0-9]+\.[0-9]+"""").containsMatchIn(buildScript))
        assertTrue(buildScript.contains("abiFilters += listOf(\"armeabi-v7a\", \"arm64-v8a\")"))
        assertTrue(buildScript.contains("abiFilters += listOf(\"x86_64\")"))
    }

    @Test
    fun `Dependabot keeps every Android Gradle dependency in one weekly update group`() {
        val dependabot = File(repoRoot, ".github/dependabot.yml").readText()
        val block = Regex(
            """(?ms)^  - package-ecosystem: "gradle"\n.*?(?=^  - package-ecosystem:|\z)""",
        ).find(dependabot)?.value.orEmpty()
        assertTrue("missing Gradle Dependabot update", block.isNotEmpty())
        assertTrue(block.contains("directory: \"/apps/android\""))
        assertTrue(block.contains("interval: \"weekly\""))
        assertTrue(block.contains("default-days: 7"))
        assertTrue(block.contains("prefix: \"build\""))
        assertTrue(block.contains("- \"dependencies\""))
        assertTrue(block.contains("- \"platform:android\""))
        assertTrue(block.contains("patterns: [\"*\"]"))
    }

    private fun String.version(name: String): String? =
        Regex("""(?m)^$name\s*=\s*"([^"]+)"$""").find(this)?.groupValues?.get(1)
}

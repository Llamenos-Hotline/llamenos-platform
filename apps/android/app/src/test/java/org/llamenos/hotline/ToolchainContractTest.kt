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
    private val connectedTestResolver = File(
        repoRoot,
        "scripts/ci/gradle-resolve-connected-test.init.gradle.kts",
    ).readText()

    @Test
    fun `the toolchain stays at or above the compatible issue 3841 baseline`() {
        assertVersionAtLeast("AGP", catalog.version("agp"), Version(9, 5, 0))
        assertVersionAtLeast("Kotlin", catalog.version("kotlin"), Version(2, 5, 0))
        assertVersionAtLeast("KSP", catalog.version("ksp"), Version(2, 3, 0))
        assertVersionAtLeast("Hilt", catalog.version("hilt"), Version(2, 61, 0))
    }

    @Test
    fun `the Gradle wrapper uses a compatible official distribution with a pinned checksum`() {
        val distributionUrl = wrapper.property("distributionUrl")
        val match = Regex("""https\\://services\.gradle\.org/distributions/gradle-([0-9]+\.[0-9]+\.[0-9]+)-bin\.zip""")
            .matchEntire(distributionUrl)
        assertTrue("wrapper must use an official Gradle binary distribution", match != null)
        assertVersionAtLeast("Gradle", Version.parse(match!!.groupValues[1]), Version(9, 9, 0))
        assertEquals("true", wrapper.property("validateDistributionUrl"))
        assertTrue(
            "wrapper checksum must be one lowercase SHA-256 digest",
            Regex("[0-9a-f]{64}").matches(wrapper.property("distributionSha256Sum")),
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
    fun `connected test resolver fails closed and resolves AGP 9 UTP files`() {
        assertTrue(
            "AGP 9.5.3 exposes resolvable unified-test-platform configurations",
            connectedTestResolver.contains(
                """it.name.startsWith("unified-test-platform") && it.isCanBeResolved""",
            ),
        )
        assertFalse(
            "the retired internal-only prefix must not be the selection criterion",
            connectedTestResolver.contains("""it.name.startsWith("_internal-unified-test-platform")"""),
        )
        assertTrue(
            "an AGP release without the expected UTP configurations must fail the resolver",
            connectedTestResolver.contains("check(platform.isNotEmpty())"),
        )
        assertTrue(connectedTestResolver.contains("platform.forEach { conf ->"))
        assertTrue(
            "every selected UTP configuration must be resolved to files, not only its dependency graph",
            connectedTestResolver.contains("conf.files.size"),
        )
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

    private fun String.version(name: String): Version =
        Version.parse(
            Regex("""(?m)^$name\s*=\s*"([^"]+)"$""").find(this)?.groupValues?.get(1)
                ?: throw AssertionError("missing $name version"),
        )

    private fun String.property(name: String): String =
        lineSequence().firstOrNull { it.startsWith("$name=") }?.substringAfter('=')
            ?: throw AssertionError("missing wrapper property $name")

    private fun assertVersionAtLeast(name: String, actual: Version, minimum: Version) {
        assertTrue("$name $actual is below the compatible baseline $minimum", actual >= minimum)
    }

    private data class Version(val major: Int, val minor: Int, val patch: Int) : Comparable<Version> {
        override fun compareTo(other: Version): Int =
            compareValuesBy(this, other, Version::major, Version::minor, Version::patch)

        override fun toString(): String = "$major.$minor.$patch"

        companion object {
            fun parse(value: String): Version {
                val parts = value.split('.')
                require(parts.size in 2..3 && parts.all { it.isNotEmpty() && it.all(Char::isDigit) }) {
                    "invalid semantic version: $value"
                }
                return Version(parts[0].toInt(), parts[1].toInt(), parts.getOrElse(2) { "0" }.toInt())
            }
        }
    }
}

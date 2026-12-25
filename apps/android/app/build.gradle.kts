import java.io.ByteArrayOutputStream
import java.io.PrintWriter
import java.io.StringWriter
import java.security.MessageDigest
import java.util.Properties
import java.util.spi.ToolProvider
import java.util.zip.ZipFile
import javax.inject.Inject
import com.android.build.api.artifact.SingleArtifact
import org.gradle.api.artifacts.component.ModuleComponentIdentifier

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.compose.compiler)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.hilt)
    alias(libs.plugins.ksp)
    alias(libs.plugins.roborazzi)
}

// ecryptfs (encrypted home dirs) has a 143-byte filename limit. D8 global synthetics
// for Compose lambdas generate filenames up to ~150 chars, causing build failures.
// So on Linux the build output must live outside the (possibly ecryptfs) checkout.
//
// It must NOT live in one fixed shared directory, though: three self-hosted CI runners
// share a single box, and this repo is routinely built from several git worktrees at
// once. Concurrent builds then delete each other's intermediates mid-run — see the
// `mergeDebugResources` / `kspDebugKotlin` "No such file or directory" failures on
// PRs #645 and #651. Scope the directory per checkout, and per CI job where possible.
//
// Resolution order:
//   1. ANDROID_BUILD_DIR — explicit override (CI pins this per job).
//   2. $RUNNER_TEMP      — GitHub Actions gives each concurrent job its own. On this
//                          fleet it resolves to /opt/runner-llamenos-N/_work/_temp,
//                          i.e. not under an encrypted home, so the limit above is moot.
//   3. /tmp              — the known-good non-ecryptfs location the original fix used.
// In cases 2 and 3 a short digest of this checkout's absolute path keeps worktrees and
// runners apart. The digest is stable per checkout, so incremental builds still hit.
val explicitBuildDir = System.getenv("ANDROID_BUILD_DIR")
if (explicitBuildDir != null) {
    layout.buildDirectory = file(explicitBuildDir)
} else if (System.getProperty("os.name")?.lowercase()?.contains("linux") == true) {
    val base = System.getenv("RUNNER_TEMP")?.takeIf { it.isNotEmpty() } ?: "/tmp"
    val checkoutId = MessageDigest.getInstance("SHA-256")
        .digest(rootProject.projectDir.absolutePath.toByteArray())
        .take(4)
        .joinToString("") { "%02x".format(it) }
    layout.buildDirectory = file("$base/llamenos-android-build-$checkoutId/app")
}

android {
    namespace = "org.llamenos.hotline"
    // 37.1, not 37.0: Compose 1.13's AAR metadata requires the minor level. compileSdk only
    // widens the APIs the code may call; targetSdk, which changes runtime behaviour, stays.
    compileSdk {
        version = release(37) {
            minorApiLevel = 1
        }
    }

    defaultConfig {
        applicationId = "org.llamenos.hotline"
        testApplicationId = "org.llamenos.hotline"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.23.2"

        testInstrumentationRunner = "org.llamenos.hotline.CucumberHiltRunner"

        // AGP 9.x no longer auto-forwards -Pandroid.testInstrumentationRunnerArguments.*
        // properties to the instrumentation runner. Explicitly forward them here so that
        // CI shard filtering (cucumberFeatures), backend URL (testHubUrl), and reset
        // secret (testSecret) reach CucumberHiltRunner.onCreate().
        val prefix = "android.testInstrumentationRunnerArguments."
        providers.gradlePropertiesPrefixedBy(prefix).get().forEach { (key, value) ->
            testInstrumentationRunnerArguments[key.removePrefix(prefix)] = value
        }
    }

    // Signing credentials resolution order:
    //   1. keystore.properties file (local dev — gitignored)
    //   2. Environment variables (CI/CD)
    // keystore.properties lives at apps/android/keystore.properties (see keystore.properties.example)
    val keystoreProps = Properties().also { props ->
        rootProject.file("keystore.properties").takeIf { it.exists() }?.reader()?.use { props.load(it) }
    }
    fun signingProp(propKey: String, envKey: String, default: String = "") =
        keystoreProps.getProperty(propKey)?.takeIf { it.isNotEmpty() }
            ?: System.getenv(envKey)?.takeIf { it.isNotEmpty() }
            ?: default

    signingConfigs {
        create("release") {
            storeFile = file(signingProp("storeFile", "KEYSTORE_PATH", "../upload-keystore.jks"))
            storePassword = signingProp("storePassword", "KEYSTORE_PASSWORD")
            keyAlias = signingProp("keyAlias", "KEY_ALIAS", "upload")
            keyPassword = signingProp("keyPassword", "KEY_PASSWORD")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            // Apply release signing when credentials are available (local keystore.properties or CI env vars).
            // Falls back to debug signing for unsigned local builds.
            val hasCredentials = signingProp("storePassword", "KEYSTORE_PASSWORD").isNotEmpty()
            if (hasCredentials) {
                signingConfig = signingConfigs.getByName("release")
            }
            ndk {
                abiFilters += listOf("armeabi-v7a", "arm64-v8a")
            }
        }
        debug {
            isMinifyEnabled = false
            applicationIdSuffix = ".debug"
            ndk {
                abiFilters += listOf("x86_64")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    sourceSets {
        getByName("main") {
            // Include generated protocol types from codegen
            kotlin.directories.add("${rootProject.projectDir}/../../packages/protocol/generated/kotlin")
        }
        // JNI .so files are in build-type source sets:
        //   src/debug/jniLibs/   — test-kdf params (x86_64 emulator)
        //   src/release/jniLibs/ — production params (arm64-v8a + armeabi-v7a)
        // Gradle discovers these automatically — no explicit config needed.
        // src/main/jniLibs is deliberately empty: refuseMainJniLibs fails the build if it is not.
        getByName("test") {
            // The pure-Kotlin seed response model that the androidTest TestApiClient decodes
            // (#3088): compiled here too so SeedResultTest can decode the server's wire JSON.
            kotlin.directories.add("src/androidTest/java/org/llamenos/hotline/helpers/seed")
            // See copyProductionNetworkSecurityConfig below: the debug build variant
            // (which `testDebugUnitTest` runs against) overrides network_security_config.xml
            // with a pin-less debug/LAN config, so CertificatePinDerivationTest reads the real
            // production file from this generated copy instead of the merged resources.
            resources.directories.add("${layout.buildDirectory.get().asFile}/generated/testFixtures")
        }
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }

    lint {
        // Translations are generated by i18n codegen from packages/i18n/locales/.
        // New strings are added to en.json first; other locales catch up asynchronously.
        // Treat missing translations as warnings, not errors, until all locales are complete.
        warning += "MissingTranslation"
    }

    testOptions {
        unitTests {
            // isReturnDefaultValues lets JVM unit tests call Android framework methods
            // (e.g. android.util.Log) without throwing UnsupportedOperationException.
            // Trade-off: framework calls that should be mocked will silently return
            // 0/false/null instead of failing loudly. Long-term fix: wrap Log behind
            // an abstraction. For now, this is the standard Android approach.
            isReturnDefaultValues = true
            // Required for Robolectric to access Android resources (strings, drawables, etc.)
            isIncludeAndroidResources = true
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

// Copy shared test vectors from packages/crypto for E2E crypto interop tests
val copyTestVectors = tasks.register<Copy>("copyTestVectors") {
    from("${rootProject.projectDir}/../../packages/crypto/tests/fixtures/test-vectors.json")
    into("src/androidTest/assets")
}

// Conformance vectors: bytes the server's own writers produced, read by the instrumented
// interop tests through Android's production readers. `stored-record-vectors.json` is
// encryptMessageForStorage / encryptCallRecordForStorage output (#1927/#1928, read by
// EnvelopeAadInteropTest); `v2/server-event.json` and `v2/hpke-wrap.json` are the crate's
// seeded v2 vectors (#2999, D1, D2, read by ServerEventInteropTest); `case-record-vectors.json` is case records
// and comments as CasesService persisted them (#2499, read by CaseRecordVectorTest). Served
// as a generated androidTest asset
// (a build directory, never the source tree) through the Variant API.
abstract class CopyCryptoVectors : DefaultTask() {
    @get:InputFiles
    abstract val vectors: ConfigurableFileCollection

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @TaskAction
    fun copy() {
        val out = outputDir.get().asFile
        out.deleteRecursively()
        out.mkdirs()
        vectors.files.forEach { it.copyTo(out.resolve(it.name)) }
    }
}

val copyCryptoVectors = tasks.register<CopyCryptoVectors>("copyCryptoVectors") {
    val fixtures = "${rootProject.projectDir}/../../packages/crypto/tests/fixtures"
    vectors.from(
        file("$fixtures/stored-record-vectors.json"),
        file("$fixtures/case-record-vectors.json"),
        // The crate-generated v2 vectors (spec D15), read by ServerEventInteropTest.
        file("$fixtures/v2/server-event.json"),
        file("$fixtures/v2/hpke-wrap.json"),
        // Device key binding (#2496), read by DeviceBindingVectorTest.
        file("$fixtures/v2/device-binding.json"),
        // Hub authority chain and recovery approvals (#2963), read by HubChainVectorTest.
        file("$fixtures/v2/hub-chain.json"),
        file("$fixtures/v2/recovery.json"),
        file("$fixtures/v2/hub-invite.json"),
        // The format-2 keyring fixtures (#3247), replayed step by step through mobileV2
        // by HubChainVectorTest.
        file("$fixtures/v2/sealed-document.json"),
        file("$fixtures/v2/group-grant.json"),
        file("$fixtures/v2/index-key.json"),
        file("$fixtures/v2/thread-key.json"),
        // A v5 backup, which holds no X-Wing seed: refused by DeviceBackupTest (#3053).
        file("$fixtures/backup-v5-without-xwing-seed.json"),
        // Member key fingerprints (#3971), read by MemberFingerprintVectorTest.
        file("$fixtures/member-fingerprint.json"),
        // Argon2id known answers (#3281), read by Argon2idKdfVectorTest.
        file("$fixtures/argon2id-kdf-vectors.json"),
    )
}

androidComponents {
    onVariants { variant ->
        variant.androidTest?.sources?.assets?.addGeneratedSourceDirectory(
            copyCryptoVectors,
            CopyCryptoVectors::outputDir,
        )
    }
}

// Copy BDD feature files from shared test-specs for the Cucumber test runner (#2389).
//
// What is copied here IS what executes: the runner only sees what is in the test APK, so an
// @android scenario whose file is not listed below is a claim nobody ever checked. A file is
// added only when (a) every selected scenario's steps are bound (`bun run test-specs:validate
// --platform android` fails on an unbound step in a shipped file) and (b) a device run shows
// each scenario passing for a reason: audit-silent-steps.ts's ratchet fails the PR when a newly
// shipped scenario "passes" through a Then that swallows its own failure.
//
// Any entry may be a directory or one file (`into(...)` keeps its place under features/); the
// CI shard list is read from these `from(...)` lines, and validate-coverage reads them too, so
// both spell out packages/test-specs/features.
//
// core/, security/ and admin/ are shared with the backend and are held back, file by file, until
// they pass for real: a feature-level @android tag also lands on their @backend scenarios, which
// have no Android steps, and most of the rest end in assertions that accept the dashboard.
// The per-file findings are on #2389.
val copyFeatureFiles = tasks.register<Copy>("copyFeatureFiles") {
    from("${rootProject.projectDir}/../../packages/test-specs/features/platform/mobile") { into("platform/mobile") }
    from("${rootProject.projectDir}/../../packages/test-specs/features/admin/blast-campaign.feature") { into("admin") }
    from("${rootProject.projectDir}/../../packages/test-specs/features/admin/custom-fields.feature") { into("admin") }
    from("${rootProject.projectDir}/../../packages/test-specs/features/admin/shift-management.feature") { into("admin") }
    from("${rootProject.projectDir}/../../packages/test-specs/features/core/contacts.feature") { into("core") }
    from("${rootProject.projectDir}/../../packages/test-specs/features/core/dashboard.feature") { into("core") }
    from("${rootProject.projectDir}/../../packages/test-specs/features/core/note-encryption.feature") { into("core") }
    from("${rootProject.projectDir}/../../packages/test-specs/features/core/role-deletion.feature") { into("core") }
    from("${rootProject.projectDir}/../../packages/test-specs/features/security/tag-create-authorization.feature") { into("security") }
    into("src/androidTest/assets/features")
}

// AGP merges `src/main/jniLibs` into EVERY variant. Native crypto lives in the build-type source
// sets (`src/debug/jniLibs` test-kdf x86_64, `src/release/jniLibs` production arm) since #355,
// and nothing in the repo writes `src/main/jniLibs` any more. A leftover copy (a pre-#355
// checkout) is not a harmless stray: when the build-type copy is missing (a fresh worktree where
// `worktree-setup --android` never ran, a failed build-mobile.sh) the stale `main/` library is
// packaged into the APK without a word, so a build that should die with UnsatisfiedLinkError
// instead ships crypto from before the HPKE/v3 migrations. Refuse it rather than gitignore it:
// an ignored directory is exactly the one nobody sees.
abstract class RefuseMainJniLibs : DefaultTask() {
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val staleLibs: ConfigurableFileCollection

    @TaskAction
    fun check() {
        val found = staleLibs.files.sorted()
        if (found.isNotEmpty()) {
            throw GradleException(
                "src/main/jniLibs must not hold native libraries — AGP packages it into every " +
                    "build variant, so a stale copy silently replaces a missing build-type library. " +
                    "Found: ${found.joinToString { it.absolutePath }}. " +
                    "Delete src/main/jniLibs and build the real ones into src/debug/jniLibs " +
                    "(test-kdf, x86_64) and src/release/jniLibs (production, arm64-v8a + armeabi-v7a): " +
                    "`bun run worktree-setup --android` or packages/crypto/scripts/build-mobile.sh android.",
            )
        }
    }
}

val refuseMainJniLibs = tasks.register<RefuseMainJniLibs>("refuseMainJniLibs") {
    group = "verification"
    description = "Fails if src/main/jniLibs holds a native library (it would be packaged into every variant)."
    staleLibs.from(fileTree("src/main/jniLibs") { include("**/*.so") })
}

tasks.named("preBuild") {
    dependsOn(copyTestVectors)
    dependsOn(copyFeatureFiles)
    dependsOn(refuseMainJniLibs)
}

// Copy the production (release-variant) network_security_config.xml into test resources so
// CertificatePinDerivationTest (#1593) can validate its <pin-set> against digests derived from
// the real ISRG root certificates. The debug build variant overrides this resource with a
// pin-less config for local/LAN development, so `testDebugUnitTest`'s merged Android resources
// never contain the production <pin-set> — this task sidesteps that by reading the file
// directly off disk, independent of which variant's resources would otherwise be merged.
val copyProductionNetworkSecurityConfig = tasks.register<Copy>("copyProductionNetworkSecurityConfig") {
    from("src/main/res/xml/network_security_config.xml")
    into(layout.buildDirectory.dir("generated/testFixtures/fixtures"))
}

// ─── Robolectric's Android framework jars, resolved by Gradle (#3101) ───────────────
// Left to itself Robolectric downloads `android-all-instrumented` from Maven Central in
// the middle of the test run, into ~/.m2 — a directory the Gradle cache never saw, so
// every merge group fetched ~150 MB at test time from a runner egress address shared
// with other jobs. A miss surfaced as a JUnit AssertionError ("Failed to fetch maven
// artifact"), which no dependency-resolution retry can tell from a real failing test
// (and gradle-retry.sh rightly refuses to retry one). So the jars are an ordinary Gradle
// dependency: resolved, retried and cached with every other artifact, copied into one
// directory, and handed to Robolectric in offline mode, where it makes no request at all.
//
// The API levels are read from the tests (`@Config(sdk = [..])`), the versions live in
// libs.versions.toml next to Robolectric's own. A level a test pins with no catalog entry
// — or a Robolectric test that pins none, which would run on the default level — fails
// HERE, at configuration, instead of as a download failure in a test.
val robolectricSdkLevels: List<Int> = run {
    val sdkPin = Regex("""\bsdk\s*=\s*\[([^\]]*)]""")
    val levels = sortedSetOf<Int>()
    fileTree("src/test") { include("**/*.kt", "**/*.java") }.files.sorted().forEach { file ->
        val text = file.readText()
        if ("RobolectricTestRunner" !in text) return@forEach
        val pins = sdkPin.findAll(text).toList()
        check(pins.isNotEmpty()) {
            "${file.name} runs under Robolectric without @Config(sdk = [..]): it would use Robolectric's default " +
                "API level, whose framework jar is not prefetched (#3101). Pin the level."
        }
        pins.forEach { pin -> pin.groupValues[1].split(',').map { it.trim() }.filter { it.isNotEmpty() }.forEach { levels += it.toInt() } }
    }
    levels.toList()
}

val versionCatalog = project.extensions.getByType<VersionCatalogsExtension>().named("libs")

// One resolvable configuration PER API level. Every level is a version of the same module
// (org.robolectric:android-all-instrumented), so a single configuration holding them all
// lets Gradle's conflict resolution keep only the highest version: API 30 silently resolved
// to the API-34 jar, and offline Robolectric would then fail the API-30 tests at startup.
val robolectricAndroidAll: Map<Int, Configuration> = robolectricSdkLevels.associateWith { level ->
    val alias = "robolectric-android-all-$level"
    val lib = versionCatalog.findLibrary(alias)
    check(lib.isPresent) {
        "a unit test pins @Config(sdk = [$level]) but libs.versions.toml has no `$alias` library: Robolectric would " +
            "download its framework jar during the test run (#3101). Add it, with the version Robolectric ${versionCatalog.findVersion("robolectric").get()} pairs with API $level."
    }
    configurations.create("robolectricAndroidAll$level") {
        isCanBeConsumed = false
        isCanBeResolved = true
        description = "Robolectric android-all-instrumented jar for API $level, which the unit tests pin (#3101)."
    }.also { dependencies.addProvider(it.name, lib.get()) }
}

// The jar each level must produce, as plain data so the check below holds no Configuration.
val robolectricSdkJars: Map<Int, String> = robolectricAndroidAll.mapValues { (_, conf) ->
    val dep = conf.dependencies.single()
    "${dep.name}-${dep.version}.jar"
}

val robolectricSdkDir = layout.buildDirectory.dir("robolectric-sdks")

val prepareRobolectricSdks = tasks.register<Sync>("prepareRobolectricSdks") {
    group = "verification"
    description = "Resolves the Robolectric framework jars the unit tests need into one directory (#3101)."
    robolectricAndroidAll.values.forEach { from(it) }
    into(robolectricSdkDir)
    // The catalog's build string must still be the one the Robolectric on the test
    // classpath asks for. Robolectric's own table (DefaultSdkProvider) holds each build
    // number; one that is gone means a Robolectric bump left the catalog behind, and
    // offline mode would only say so when a test starts.
    val robolectricJar = configurations.named("debugUnitTestRuntimeClasspath").map { classpath ->
        classpath.incoming.artifactView {
            componentFilter { it is ModuleComponentIdentifier && it.module == "robolectric" }
        }.files
    }
    inputs.files(robolectricJar)
    inputs.property("robolectricSdkJars", robolectricSdkJars)
    doLast {
        val table = robolectricJar.get().single()
        val provider = ZipFile(table).use { zip ->
            zip.getInputStream(zip.getEntry("org/robolectric/plugins/DefaultSdkProvider.class")).readBytes().toString(Charsets.ISO_8859_1)
        }
        robolectricSdkJars.forEach { (level, jar) ->
            val build = Regex("""-robolectric-([A-Za-z0-9]+)-""").find(jar)?.groupValues?.get(1)
            check(build != null && build in provider) {
                "libs.versions.toml pins $jar for API $level, but Robolectric ${table.name} no longer lists build $build: " +
                    "update the robolectric-android-all-* versions to the ones this Robolectric release pairs with its API levels (#3101)."
            }
        }
        val have = robolectricSdkDir.get().asFile.list().orEmpty().toSet()
        val missing = robolectricSdkJars.filterValues { it !in have }
        check(missing.isEmpty()) {
            "no framework jar for API levels ${missing.keys} (expected ${missing.values}) in ${robolectricSdkDir.get().asFile}, found ${have.sorted()}"
        }
    }
}

tasks.withType<Test>().configureEach {
    dependsOn(copyProductionNetworkSecurityConfig)
    dependsOn(prepareRobolectricSdks)
    inputs.dir(robolectricSdkDir).withPropertyName("robolectricSdks").withPathSensitivity(PathSensitivity.NAME_ONLY)
    // Offline: Robolectric looks only in this directory and fails at once, naming the
    // missing jar, instead of reaching for Maven. The path is set at execution so the
    // absolute location is not part of the task's cache key.
    systemProperty("robolectric.offline", "true")
    doFirst { systemProperty("robolectric.dependency.dir", robolectricSdkDir.get().asFile.absolutePath) }
    // A failure prints its message, cause chain and stack in the build log itself. The
    // default ("AssertionError at Foo.kt:757", no expected/actual) left #1811's queue
    // ejection undiagnosable from CI, where the log is often the only evidence.
    testLogging {
        events(org.gradle.api.tasks.testing.logging.TestLogEvent.FAILED)
        exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
        showCauses = true
        showStackTraces = true
    }
}
// The copied fixture is consumed as a test `resources.srcDir`, so the resource-merging task
// for each unit test variant (e.g. processDebugUnitTestJavaRes) also needs an explicit
// dependency — Gradle doesn't infer it from the sourceSet wiring alone.
tasks.matching { it.name.endsWith("UnitTestJavaRes") }.configureEach {
    dependsOn(copyProductionNetworkSecurityConfig)
}

/**
 * The M1 capability probe as a ratcheting gate.
 *
 * `M1CapabilityProbe` drives the real app against a live backend, one flow per test
 * method. Every method named in `src/androidTest/m1-probe-required.txt` must pass, each
 * in its own instrumentation process after `pm clear` (every flow starts from a fresh
 * install). The list is the floor: a PR that makes another method pass adds it in the
 * same PR, and a regression below the list fails the build. There is no exemption list —
 * a method that is not listed is simply not claimed yet.
 *
 * A line starting `+` CONTINUES the flow above it: it runs on that flow's install, with no
 * `pm clear`, which is how a restart phase (`+notesAfterRestart` after `notesCreate`) reads
 * back what phase 1 left. A continuation whose predecessor failed is not run and fails too —
 * it has nothing to read, and reporting it as passed or skipped would hide the regression.
 *
 * The Cucumber runner only runs JUnit classes when `cucumberUseAndroidJUnitRunner=true`
 * is passed, which is why `connectedDebugAndroidTest` alone never ran the probe.
 */
abstract class M1ProbeGate @Inject constructor(
    private val execOps: ExecOperations,
) : DefaultTask() {
    @get:InputFile
    abstract val requiredList: RegularFileProperty

    @get:Internal
    abstract val adb: RegularFileProperty

    /** Forwarded to the probe (`testHubUrl`, `testSecret`). */
    @get:Input
    abstract val probeArgs: MapProperty<String, String>

    @get:OutputDirectory
    abstract val reportDir: DirectoryProperty

    private data class Required(val method: String, val role: String?, val continuesPrevious: Boolean) {
        val label get() = (if (continuesPrevious) "+" else "") + if (role == null) method else "$method[$role]"
    }

    private fun adb(vararg args: String): String {
        val out = ByteArrayOutputStream()
        execOps.exec {
            commandLine(adb.get().asFile.absolutePath, *args)
            standardOutput = out
            errorOutput = out
            isIgnoreExitValue = true
        }
        return out.toString(Charsets.UTF_8)
    }

    @TaskAction
    fun run() {
        val required = requiredList.get().asFile.readLines()
            .map { it.substringBefore('#').trim() }
            .filter { it.isNotEmpty() }
            .map { line ->
                val parts = line.split(Regex("\\s+"))
                check(parts.size <= 2) { "m1-probe-required.txt: expected '[+]<method> [role]', got '$line'" }
                val continues = parts[0].startsWith("+")
                Required(parts[0].removePrefix("+"), parts.getOrNull(1), continues)
            }
        if (required.isEmpty()) throw GradleException("m1-probe-required.txt lists no probe methods — a gate that runs nothing passes nothing")
        if (required.first().continuesPrevious) {
            throw GradleException("m1-probe-required.txt: '${required.first().label}' continues a flow, but no flow precedes it")
        }

        // adb honours ANDROID_SERIAL; without it, more than one device is ambiguous.
        val devices = adb("devices").lines().drop(1).count { it.endsWith("\tdevice") }
        if (devices == 0) throw GradleException("M1 probe gate: no device connected")
        if (devices > 1 && System.getenv("ANDROID_SERIAL").isNullOrEmpty()) {
            throw GradleException("M1 probe gate: $devices devices connected — set ANDROID_SERIAL")
        }

        val reports = reportDir.get().asFile.apply { deleteRecursively(); mkdirs() }
        val failed = mutableListOf<String>()
        var previousPassed = false
        for (entry in required) {
            if (entry.continuesPrevious && !previousPassed) {
                logger.lifecycle("M1 probe FAIL ${entry.label} (not run: the flow it continues failed)")
                // No `.instrument.txt`: nothing ran, so the failure's cause is the predecessor's
                // report (classify-infra-failure.py reads only those), not a second one.
                reports.resolve("${entry.label.replace(Regex("[^A-Za-z0-9_.-]"), "_")}.not-run.txt")
                    .writeText("not run: the flow it continues failed\n")
                failed += entry.label
                continue
            }
            if (!entry.continuesPrevious) adb("shell", "pm", "clear", "$APP_ID")
            adb("logcat", "-c")
            val args = buildList {
                addAll(listOf("shell", "am", "instrument", "-w", "-e", "cucumberUseAndroidJUnitRunner", "true"))
                addAll(listOf("-e", "class", "$PROBE_CLASS#${entry.method}"))
                probeArgs.get().forEach { (k, v) -> addAll(listOf("-e", k, v)) }
                entry.role?.let { addAll(listOf("-e", "probeRole", it)) }
                add(INSTRUMENTATION)
            }
            val output = adb(*args.toTypedArray())
            val evidence = adb("logcat", "-d", "-s", "PROBE:*")
            val name = entry.label.replace(Regex("[^A-Za-z0-9_.-]"), "_")
            reports.resolve("$name.instrument.txt").writeText(output)
            reports.resolve("$name.probe.txt").writeText(evidence)
            // Exactly one test, and it passed. "OK (0 tests)" is a probe method that no
            // longer exists, and must fail like any other regression.
            val passed = Regex("^OK \\(1 test\\)", RegexOption.MULTILINE).containsMatchIn(output)
            logger.lifecycle("M1 probe ${if (passed) "PASS" else "FAIL"} ${entry.label}")
            previousPassed = passed
            if (!passed) {
                failed += entry.label
                logger.error(evidence.lines().filter { "PROBE" in it }.takeLast(25).joinToString("\n"))
            }
        }
        if (failed.isNotEmpty()) {
            throw GradleException(
                "M1 probe gate: ${failed.size} of ${required.size} required flows regressed: $failed " +
                    "(evidence: ${reports.absolutePath})",
            )
        }
        logger.lifecycle("M1 probe gate: all ${required.size} required flows pass")
    }

    companion object {
        const val APP_ID = "org.llamenos.hotline.debug"
        const val PROBE_CLASS = "org.llamenos.hotline.discovery.M1CapabilityProbe"
        const val INSTRUMENTATION = "org.llamenos.hotline/org.llamenos.hotline.CucumberHiltRunner"
    }
}

val m1ProbeGate = tasks.register<M1ProbeGate>("m1ProbeGate") {
    group = "verification"
    description = "Runs every required M1 capability probe flow against the live backend (testHubUrl)."
    dependsOn("installDebug", "installDebugAndroidTest")
    requiredList = layout.projectDirectory.file("src/androidTest/m1-probe-required.txt")
    adb = androidComponents.sdkComponents.adb
    val prefix = "android.testInstrumentationRunnerArguments."
    probeArgs = listOf("testHubUrl", "testSecret")
        .mapNotNull { key -> (project.findProperty(prefix + key) as String?)?.let { key to it } }
        .toMap()
    reportDir = layout.buildDirectory.dir("reports/m1-probe")
    // Never cached: it measures a live server and device, not its inputs.
    outputs.upToDateWhen { false }
}

// The Android E2E job runs `connectedDebugAndroidTest`; the gate rides on it so CI enforces
// the ratchet wherever the Cucumber suite runs. The connected task uninstalls the APKs when
// it finishes, so the gate's own installs must come after it.
tasks.matching { it.name == "connectedDebugAndroidTest" }.configureEach { finalizedBy(m1ProbeGate) }
tasks.matching { it.name == "installDebug" || it.name == "installDebugAndroidTest" }.configureEach {
    mustRunAfter("connectedDebugAndroidTest")
}

// Hilt's processors read each class's Kotlin metadata through kotlin-metadata-jvm, and a
// release of Hilt bundles the one it was built against (2.3.21 in Hilt 2.61). That library
// refuses metadata newer than itself, so the build failed on Kotlin 2.5 with "Provided Metadata
// instance has version 2.5.0, while maximum supported version is 2.4.0", and Hilt's own error
// says to update it. Track the Kotlin version instead of Hilt's copy, so a Kotlin bump is
// one number again. Only the processor classpaths: nothing runtime ever sees it.
configurations
    .matching { it.name.startsWith("hiltAnnotationProcessor") || it.name.startsWith("ksp") }
    .configureEach {
        resolutionStrategy.eachDependency {
            if (requested.group == "org.jetbrains.kotlin" && requested.name == "kotlin-metadata-jvm") {
                useVersion(libs.versions.kotlin.get())
                because("Hilt's bundled kotlin-metadata-jvm cannot read metadata from a newer Kotlin")
            }
        }
    }

// ─── Release logcat, against R8's output (#3916, #3940) ─────────────────────
// Two scans of bytecode for android.util.Log calls; neither runs any of it.
//  1. checkReleaseLibraryLogcat: OkHttp and UnifiedPush, minified on their own with the release
//     rules by the same R8 (the one inside AGP): no write of any kind may survive. In the APK,
//     R8 has merged and inlined their code into other classes, so only here can a write be
//     pinned on them. It builds no APK and runs with testDebugUnitTest.
//  2. checkReleaseApkLogcat: the release APK, the app and every library: no Log call may take a
//     Throwable. It builds the minified release APK, so nothing depends on it; CI runs it in
//     its own job (`android-release-logcat`).
@CacheableTask
abstract class CheckReleaseLibraryLogcat @Inject constructor(
    private val execOps: ExecOperations,
) : DefaultTask() {
    /** The libraries and what they need, at the versions release ships. */
    @get:Classpath
    abstract val libraries: ConfigurableFileCollection

    @get:Classpath
    abstract val androidJar: ListProperty<RegularFile>

    @get:Classpath
    abstract val r8: ConfigurableFileCollection

    @get:InputFiles
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val rules: ConfigurableFileCollection

    @get:OutputDirectory
    abstract val workDir: DirectoryProperty

    @TaskAction
    fun run() {
        val work = workDir.get().asFile.apply { deleteRecursively(); mkdirs() }
        val problems = libraryWrites(work)
        if (problems.isNotEmpty()) {
            throw GradleException("release logcat (#3916):\n" + problems.joinToString("\n"))
        }
    }

    /** Every android.util.Log write left in OkHttp and UnifiedPush after R8. */
    private fun libraryWrites(work: File): List<String> {
        // Entry points. For OkHttp, its public API and startup initializer: keeping internal
        // members would keep the writer the rules make unreachable. UnifiedPush has no such
        // writer, so all of it is scanned.
        val entryPoints = work.resolve("entry-points.pro")
        entryPoints.writeText(
            """
            -keep,allowoptimization public class okhttp3.*, okhttp3.internal.platform.PlatformInitializer { public protected *; }
            -keep,allowoptimization class org.unifiedpush.android.connector.** { *; }
            -dontobfuscate
            -dontwarn **
            """.trimIndent(),
        )
        val minified = work.resolve("minified.jar")
        val r8Command = buildList {
            add(File(System.getProperty("java.home"), "bin/java").path)
            addAll(listOf("-cp", r8.asPath, "com.android.tools.r8.R8", "--release", "--classfile"))
            addAll(listOf("--output", minified.path))
            androidJar.get().forEach { addAll(listOf("--lib", it.asFile.path)) }
            (rules.files + entryPoints).forEach { addAll(listOf("--pg-conf", it.path)) }
            libraries.files.forEach { add(it.path) }
        }
        // R8 lists every app rule that matches nothing in this small input: keep it for failures.
        val r8Log = ByteArrayOutputStream()
        val r8Result = execOps.exec {
            commandLine(r8Command)
            standardOutput = r8Log
            errorOutput = r8Log
            isIgnoreExitValue = true
        }
        if (r8Result.exitValue != 0) throw GradleException("release logcat: R8 failed\n$r8Log")

        val classes = ZipFile(minified).use { zip ->
            zip.entries().asSequence().map { it.name }.filter { it.endsWith(".class") && !it.endsWith("module-info.class") }
                .map { it.removeSuffix(".class") }.toList()
        }
        // Without these the scan proves nothing. AndroidPlatform and the socket adapter are
        // the Android 8–9 path.
        val missing = listOf(
            "okhttp3/internal/platform/Android10Platform",
            "okhttp3/internal/platform/AndroidPlatform",
            "okhttp3/internal/platform/android/AndroidLog",
            "okhttp3/internal/platform/android/StandardAndroidSocketAdapter",
            "org/unifiedpush/android/connector/MessagingReceiver",
        ) - classes.toSet()
        if (missing.isNotEmpty()) throw GradleException("release logcat: R8's output lacks $missing")

        val javap = ToolProvider.findFirst("javap").orElseThrow()
        val logMethod = Regex("""Methodref\s.*// android/util/Log\.(\w+):""")
        val writes = classes.flatMap { name ->
            val out = StringWriter()
            val status = javap.run(PrintWriter(out), PrintWriter(out), "-v", "-p", "-cp", minified.path, name)
            if (status != 0) throw GradleException("release logcat: javap could not read $name\n$out")
            // The constant pool names every method a class calls or takes a reference to.
            // isLoggable only reads a tag's level; every other Log method is, or feeds, a write.
            logMethod.findAll(out.toString()).map { it.groupValues[1] }
                .filter { it != "isLoggable" }
                .map { "$name calls Log.$it" }
                .toList()
        }
        logger.lifecycle("release logcat: ${classes.size} minified library classes, writes left: ${writes.size}")
        return writes.map { "minified library class $it" }
    }
}

@CacheableTask
abstract class CheckReleaseApkLogcat @Inject constructor(
    private val execOps: ExecOperations,
) : DefaultTask() {
    @get:InputDirectory
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val releaseApks: DirectoryProperty

    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val releaseMapping: RegularFileProperty

    /** The build tools' disassembler; [buildToolsVersion] stands for it in the cache key. */
    @get:Internal
    abstract val dexdump: RegularFileProperty

    @get:Input
    abstract val buildToolsVersion: Property<String>

    @get:OutputDirectory
    abstract val workDir: DirectoryProperty

    @TaskAction
    fun run() {
        val work = workDir.get().asFile.apply { deleteRecursively(); mkdirs() }
        val problems = releaseApkProblems(work)
        if (problems.isNotEmpty()) {
            throw GradleException("release logcat (#3916):\n" + problems.joinToString("\n"))
        }
    }

    /** Every Log call taking a Throwable anywhere in the release APK, and AppLog's own output. */
    private fun releaseApkProblems(work: File): List<String> {
        // R8 renames, merges and inlines classes. The mapping gives each class its original name,
        // and says which classes now hold AppLog's code.
        val originalNames = mutableMapOf<String, String>()
        val appLogHolders = mutableSetOf<String>()
        val classLine = Regex("""^(\S+) -> (\S+):$""")
        val appLog = "org.llamenos.hotline.logging.AppLog"
        releaseMapping.get().asFile.useLines { lines ->
            var current = ""
            lines.forEach { line ->
                classLine.matchEntire(line)?.let { header ->
                    current = header.groupValues[2]
                    originalNames[current] = header.groupValues[1]
                    if (header.groupValues[1] == appLog) appLogHolders += current
                }
                if ("$appLog." in line) appLogHolders += current
            }
        }

        val apks = releaseApks.get().asFile.walk().filter { it.extension == "apk" }.toList()
        if (apks.isEmpty()) throw GradleException("release logcat: no release APK to scan")
        val dexes = apks.flatMap { apk ->
            ZipFile(apk).use { zip ->
                zip.entries().asSequence().filter { it.name.endsWith(".dex") }.map { entry ->
                    work.resolve("${apk.nameWithoutExtension}-${entry.name}").also { dex ->
                        zip.getInputStream(entry).use { input -> dex.outputStream().use { input.copyTo(it) } }
                    }
                }.toList()
            }
        }

        val classDescriptor = Regex("""^\s+Class descriptor\s+: 'L(.*);'""")
        val logCall = Regex("""Landroid/util/Log;\.(\w+):\(([^)]*)\)""")
        val withThrowable = sortedSetOf<String>()
        var appLogWrites = false
        dexes.forEach { dex ->
            val listing = work.resolve("${dex.name}.txt")
            listing.outputStream().use { out ->
                execOps.exec {
                    commandLine(dexdump.get().asFile.absolutePath, "-d", dex.absolutePath)
                    standardOutput = out
                }
            }
            listing.useLines { lines ->
                var current = ""
                lines.forEach { line ->
                    classDescriptor.find(line)?.let { current = it.groupValues[1].replace('/', '.') }
                    val (method, parameters) = logCall.find(line)?.destructured ?: return@forEach
                    if (method == "println" && current in appLogHolders) appLogWrites = true
                    if ("Ljava/lang/Throwable;" in parameters) {
                        withThrowable += "release APK class $current (${originalNames[current] ?: current}) " +
                            "calls Log.$method with a Throwable"
                    }
                }
            }
            // Scanned: keep both out of the task's cached output.
            listing.delete()
            dex.delete()
        }
        logger.lifecycle("release logcat: ${dexes.size} dex files, calls with a Throwable: ${withThrowable.size}")

        // AppLog's release output is a println of fixed text. Not finding it means the rules
        // removed it, or this scan reads nothing.
        val silenced = "release APK: AppLog's Log.println is missing".takeUnless { appLogWrites }
        return withThrowable.toList() + listOfNotNull(silenced)
    }
}

val checkReleaseLibraryLogcat = tasks.register<CheckReleaseLibraryLogcat>("checkReleaseLibraryLogcat") {
    group = "verification"
    description = "Fails if minified OkHttp or UnifiedPush can write to logcat."
    dependsOn("extractProguardFiles")
    // R8 ships inside the Android Gradle plugin: this is the one that minifies releases.
    r8.from(File(Class.forName("com.android.tools.r8.R8").protectionDomain.codeSource.location.toURI()))
    rules.from(android.getDefaultProguardFile("proguard-android-optimize.txt"), file("proguard-rules.pro"))
    workDir = layout.buildDirectory.dir("release-library-logcat")
}

val checkReleaseApkLogcat = tasks.register<CheckReleaseApkLogcat>("checkReleaseApkLogcat") {
    group = "verification"
    description = "Fails if the release APK passes a Throwable to logcat or has lost AppLog's output."
    workDir = layout.buildDirectory.dir("release-apk-logcat")
    buildToolsVersion = android.buildToolsVersion
    dexdump = androidComponents.sdkComponents.sdkDirectory.map { it.file("build-tools/${android.buildToolsVersion}/dexdump") }
}

androidComponents {
    checkReleaseLibraryLogcat.configure { androidJar = sdkComponents.bootClasspath }
    onVariants(selector().withName("release")) { variant ->
        val checked = setOf("okhttp-android", "okio-jvm", "kotlin-stdlib", "annotations", "connector")
        val artifactType = Attribute.of("artifactType", String::class.java)
        fun releaseFiles(type: String) = variant.runtimeConfiguration.incoming.artifactView {
            attributes { attribute(artifactType, type) }
            componentFilter { it is ModuleComponentIdentifier && it.module in checked }
        }.files
        // The artifact providers make the APK scan, and nothing else here, build the release APK.
        checkReleaseApkLogcat.configure {
            releaseApks = variant.artifacts.get(SingleArtifact.APK)
            releaseMapping = variant.artifacts.get(SingleArtifact.OBFUSCATION_MAPPING_FILE)
        }
        checkReleaseLibraryLogcat.configure {
            libraries.from(releaseFiles("android-classes-jar"))
            // The libraries' own consumer rules, which the release build merges in too.
            rules.from(releaseFiles("android-consumer-proguard-rules").asFileTree)
        }
    }
}

tasks.matching { it.name == "testDebugUnitTest" }.configureEach { dependsOn(checkReleaseLibraryLogcat) }

dependencies {
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.material3)
    implementation(libs.compose.ui)
    implementation(libs.compose.ui.graphics)
    implementation(libs.compose.material.icons)
    implementation(libs.compose.navigation)
    implementation(libs.activity.compose)
    implementation(libs.lifecycle.viewmodel)
    implementation(libs.core.ktx)

    implementation(libs.hilt.android)
    ksp(libs.hilt.compiler)
    implementation(libs.hilt.navigation)

    implementation(libs.okhttp)
    implementation(libs.coroutines.android)
    implementation(libs.coroutines.core)
    implementation(libs.kotlinx.serialization.json)

    implementation(libs.datastore.preferences)
    implementation(libs.play.services.location)
    implementation(libs.security.crypto)
    implementation(libs.androidx.biometric)

    implementation(libs.unifiedpush) {
        // UnifiedPush v3 depends on com.google.crypto.tink:tink which conflicts
        // with tink-android pulled by security-crypto. Exclude the JVM variant;
        // tink-android satisfies the same API on Android.
        exclude(group = "com.google.crypto.tink", module = "tink")
    }

    // CameraX for QR code scanning (device linking)
    implementation(libs.camerax.core)
    implementation(libs.camerax.camera2)
    implementation(libs.camerax.lifecycle)
    implementation(libs.camerax.view)

    // ML Kit for barcode/QR detection
    implementation(libs.mlkit.barcode)

    // JNA for UniFFI-generated Rust bindings (llamenos-core)
    implementation(libs.jna) { artifact { type = "aar" } }

    // Linphone SDK for SIP/VoIP (multi-hub parallel ringing)
    implementation("org.linphone:linphone-sdk-android:5.4.100")

    debugImplementation(libs.compose.ui.test.manifest)

    testImplementation(libs.junit)
    testImplementation(libs.coroutines.test)
    // Compose UI assertions on the JVM via Robolectric (incoming-call screen tests)
    testImplementation(platform(libs.compose.bom))
    testImplementation(libs.compose.ui.test.junit4)
    testImplementation(libs.compose.ui.test.manifest)
    testImplementation(libs.okhttp.mockwebserver)
    testImplementation(libs.turbine)
    testImplementation(libs.mockk)
    // Objenesis 3.3's JAR index breaks Robolectric on AGP's transformed test classpath.
    testImplementation(libs.objenesis)
    testImplementation(kotlin("test"))
    testImplementation(libs.roborazzi)
    testImplementation(libs.roborazzi.compose)
    testImplementation(libs.robolectric)
    // Compose UI tests on the JVM via Robolectric (e.g. PIN pad entry tests)
    testImplementation(platform(libs.compose.bom))
    testImplementation(libs.compose.ui.test.junit4)

    androidTestImplementation(libs.espresso)
    androidTestImplementation(platform(libs.compose.bom))
    androidTestImplementation(libs.compose.ui.test.junit4)
    androidTestImplementation(libs.coroutines.test)
    androidTestImplementation(libs.test.runner)
    androidTestImplementation(libs.test.ext.junit)
    androidTestImplementation(libs.cucumber.android)
    androidTestImplementation(kotlin("test"))
    // EnvelopeAadInteropTest builds a device-key blob around the conformance
    // fixture's fixed X25519 reader key (Argon2id KEK), so the real mobileUnlock path
    // can load it. Test-only: the app never derives a KEK outside Rust.
    androidTestImplementation(libs.bouncycastle.prov)
}

// cucumber-core's formatters (testng-xml-formatter 0.2.0, junit-xml-formatter 0.5.0) ask for
// io.cucumber:query as the DYNAMIC range [12.2.0,13.0.0). Gradle lists a range's versions from
// the registry once its cached listing is older than 24 hours, and the warm dependency cache is
// only rewritten when the dependency files change, so every shard re-asked Maven Central for
// maven-metadata.xml at the same moment, from one egress address. One HTTP 429 disables the
// repository for the rest of the build, and this range was then the only resolution that could
// not be answered from the cache: merge group 49964299988 lost android-e2e (1) to it, on all three
// attempts, while its warm-cache siblings passed (#3222). 12.2.0 is the highest version in that
// range on Maven Central (the next release is 13.0.0), so the graph is byte-for-byte the same.
// The rule matches the exact requested range, so a cucumber upgrade that moves the range makes
// it inert instead of silently downgrading, and the new range is visible again.
configurations.configureEach {
    resolutionStrategy.eachDependency {
        if (requested.group == "io.cucumber" && requested.name == "query" &&
            requested.version == "[12.2.0,13.0.0)"
        ) {
            useVersion("12.2.0")
            because("a dynamic range re-queries the registry every 24h; 12.2.0 is its newest version (#3222)")
        }
    }
}

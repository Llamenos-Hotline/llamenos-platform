package org.llamenos.hotline.service

import android.app.Application
import androidx.test.core.app.ApplicationProvider
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowSpeechRecognizer
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * #2951 / #3160 — speech recognition must fail closed. A device without an on-device
 * recognizer gets no recognizer at all, and no source file may reach a cloud-backed
 * recogniser by any route: not the default service, not an intent another app resolves.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [30], application = Application::class)
class OnDeviceSpeechTest {

    @Test
    fun `pre-API-31 device has no recognizer and does not fall back to the default service`() {
        val context = ApplicationProvider.getApplicationContext<Application>()
        assertFalse(OnDeviceSpeech.isAvailable(context))
        assertNull(OnDeviceSpeech.create(context))
    }

    /**
     * Structural guard: the default recognition service is reachable only through
     * `createSpeechRecognizer`. `createOnDeviceSpeechRecognizer` is the single allowed
     * constructor, and only [OnDeviceSpeech] calls it.
     */
    @Test
    fun `no source file can construct the default (cloud) recognizer`() {
        val files = SpeechSources.mainKotlinFiles()

        val cloudRecognizer = Regex("""\bcreateSpeechRecognizer\s*\(""")
        val onDeviceRecognizer = Regex("""\bcreateOnDeviceSpeechRecognizer\s*\(""")
        val cloud = files.filter { cloudRecognizer.containsMatchIn(it.readText()) }.map { it.name }
        val onDevice = files.filter { onDeviceRecognizer.containsMatchIn(it.readText()) }.map { it.name }

        assertEquals(emptyList(), cloud, "createSpeechRecognizer binds the cloud-backed default service")
        assertEquals(
            listOf("OnDeviceSpeech.kt"), onDevice,
            "Recognizers must be built through OnDeviceSpeech.create",
        )
    }

    /**
     * #3160 — the speech API surface is an allowlist. A file outside it that touches
     * `android.speech.*` (or an `android.speech.action.*` string) is a new route to a
     * recogniser and has to be reviewed against #2951 before this list grows.
     */
    @Test
    fun `only the allowlisted files reference android speech APIs`() {
        val offenders = SpeechSources.mainKotlinFiles()
            .filter { SpeechGuard.referencesSpeechApi(it.readText()) }
            .map { SpeechSources.relative(it) }
            .filterNot { it in SpeechGuard.ALLOWED_SPEECH_FILES }
        assertEquals(
            emptyList(), offenders,
            "These files reference android.speech.* — review against #2951 before allowlisting",
        )

        val present = SpeechSources.mainKotlinFiles().map { SpeechSources.relative(it) }.toSet()
        assertEquals(
            emptySet(), SpeechGuard.ALLOWED_SPEECH_FILES - present,
            "Allowlisted file no longer exists — drop it from ALLOWED_SPEECH_FILES",
        )
    }

    /** The manifest is a route too: a `RecognitionService` declaration or an `android.speech` query. */
    @Test
    fun `no manifest declares or queries a speech service`() {
        val manifests = File("src").walkTopDown().filter { it.name == "AndroidManifest.xml" }.toList()
        assertTrue(manifests.isNotEmpty(), "No manifests found from ${File(".").absolutePath}")
        val offenders = manifests.filter { it.readText().contains("android.speech") }.map { it.path }
        assertEquals(emptyList(), offenders)
    }

    /**
     * #3160 — inside the allowlisted files a recogniser intent only ever goes to
     * `SpeechRecognizer.startListening` on the on-device recogniser. Launching it with
     * `startActivity*`, an activity-result launcher or a service bind hands the audio to
     * whatever resolves the intent, which in practice is a cloud recogniser.
     */
    @Test
    fun `allowlisted files never launch a recognizer intent`() {
        for (path in SpeechGuard.ALLOWED_SPEECH_FILES) {
            val violations = SpeechGuard.intentRoutingViolations(File(SpeechSources.ROOT, path).readText())
            assertEquals(emptyList(), violations, "$path routes a speech intent outside startListening")
        }
    }

    /**
     * The guard is itself under test: each route the issue names, written the way a future
     * change would write it, must be reported. Without this the guard could rot into a no-op.
     */
    @Test
    fun `the guard reports every route to a cloud recogniser`() {
        val launch = "startActivity(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH))"
        assertTrue(SpeechGuard.referencesSpeechApi("import android.speech.RecognizerIntent\n$launch"))
        assertTrue(SpeechGuard.referencesSpeechApi("""val a = "android.speech.action.RECOGNIZE_SPEECH""""))
        assertTrue(SpeechGuard.referencesSpeechApi("val r = android.speech.SpeechRecognizer.createOnDeviceSpeechRecognizer(c)"))
        assertFalse(SpeechGuard.referencesSpeechApi("// android.speech.SpeechRecognizer is documented elsewhere"))

        val routes = listOf(
            launch,
            "context.startActivity(createRecognizerIntent())",
            "activity.startActivityForResult(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH), 1)",
            "val l = registerForActivityResult(StartActivityForResult()) {}",
            "val l = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {}",
            "context.bindService(Intent(RecognitionService.SERVICE_INTERFACE), conn, 0)",
            "startActivity(Intent(RecognizerIntent.ACTION_WEB_SEARCH))",
            "val i = Intent(RecognizerIntent.ACTION_VOICE_SEARCH_HANDS_FREE)",
            "val i = Intent(\"android.speech.action.WEB_SEARCH\")",
        )
        for (route in routes) {
            assertTrue(SpeechGuard.intentRoutingViolations(route).isNotEmpty(), "Guard missed: $route")
        }

        // What the legitimate callers do must stay legal.
        val legitimate = listOf(
            "recognizer.startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH))",
            "recognizer.startListening(createRecognizerIntent())",
            "rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}",
            "// startActivity(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)) is forbidden",
        )
        for (ok in legitimate) {
            assertEquals(emptyList(), SpeechGuard.intentRoutingViolations(ok), "Guard rejected: $ok")
        }
    }
}

/**
 * #3160 — on API 31+ a device without an on-device model gets no recogniser and no
 * fallback. Run at API 34 so `isOnDeviceRecognitionAvailable` is a real answer, not the
 * pre-31 short-circuit the sibling test covers.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class OnDeviceSpeechApi31Test {

    @Before
    fun resetShadow() = ShadowSpeechRecognizer.reset()

    @After
    fun restoreShadow() = ShadowSpeechRecognizer.reset()

    @Test
    fun `API 31+ with on-device recognition unavailable creates no recognizer and does not fall back`() {
        ShadowSpeechRecognizer.setIsOnDeviceRecognitionAvailable(false)
        val context = ApplicationProvider.getApplicationContext<Application>()

        assertFalse(OnDeviceSpeech.isAvailable(context))
        assertNull(OnDeviceSpeech.create(context))
        // Any recogniser built by any constructor — including the default (cloud) service —
        // registers here, so null means nothing was constructed at all.
        assertNull(ShadowSpeechRecognizer.getLatestSpeechRecognizer())
    }

    @Test
    fun `API 31+ with on-device recognition available builds the on-device recognizer`() {
        ShadowSpeechRecognizer.setIsOnDeviceRecognitionAvailable(true)
        val context = ApplicationProvider.getApplicationContext<Application>()

        assertTrue(OnDeviceSpeech.isAvailable(context))
        val recognizer = OnDeviceSpeech.create(context)
        assertNotNull(recognizer)
        assertEquals(recognizer, ShadowSpeechRecognizer.getLatestSpeechRecognizer())
    }
}

private object SpeechSources {
    val ROOT = File("src/main/java")

    fun mainKotlinFiles(): List<File> {
        assertTrue(ROOT.isDirectory, "Source dir not found from ${File(".").absolutePath}")
        val files = ROOT.walkTopDown().filter { it.extension == "kt" }.toList()
        assertTrue(files.size > 50, "Guard scanned too few files (${files.size}) to mean anything")
        return files
    }

    fun relative(file: File): String = file.relativeTo(ROOT).invariantSeparatorsPath
}

private object SpeechGuard {
    /**
     * Every file that may touch `android.speech.*`. [OnDeviceSpeech] constructs the recogniser;
     * the other two drive an already-built on-device recogniser with `startListening` and
     * handle its callbacks. Adding a file here is a #2951 review, not a formality.
     */
    val ALLOWED_SPEECH_FILES = setOf(
        "org/llamenos/hotline/service/OnDeviceSpeech.kt",
        "org/llamenos/hotline/service/TranscriptionService.kt",
        "org/llamenos/hotline/ui/reports/AudioInputButton.kt",
    )

    private val speechApi = Regex("""\bandroid\.speech\b""")

    /** Calls that launch an intent or bind a service; none has a reason to appear next to speech. */
    private val launchCalls = Regex(
        """\b(startActivity|startActivities|startActivityForResult|startActivityIfNeeded|""" +
            """startService|startForegroundService|bindService|bindServiceAsUser|bindIsolatedService)\s*\(""",
    )
    private val launcherCalls = Regex("""\b(registerForActivityResult|rememberLauncherForActivityResult)\s*\(""")
    private val permissionContract = Regex("""\bRequest(Multiple)?Permissions?\s*\(""")

    /** Routes to a recogniser other than `SpeechRecognizer.startListening`. */
    private val otherRoutes = listOf(
        Regex("""\bRecognitionService\b"""),
        Regex("""\bACTION_WEB_SEARCH\b"""),
        Regex("""\bACTION_VOICE_SEARCH_HANDS_FREE\b"""),
        Regex("""\bStartActivityForResult\b"""),
        // A literal action string instead of the RecognizerIntent constant.
        Regex("""android\.speech\.action\.\w+"""),
        Regex("""android\.speech\.RecognitionService"""),
    )

    fun referencesSpeechApi(source: String): Boolean = speechApi.containsMatchIn(stripComments(source))

    fun intentRoutingViolations(source: String): List<String> {
        val code = stripComments(source)
        val violations = mutableListOf<String>()
        launchCalls.findAll(code).forEach { violations += "launch/bind call: ${it.value}" }
        launcherCalls.findAll(code).forEach { match ->
            val args = balancedArguments(code, match.range.last)
            if (!permissionContract.containsMatchIn(args)) violations += "non-permission launcher: ${match.value}"
        }
        otherRoutes.forEach { route -> route.findAll(code).forEach { violations += "route: ${it.value}" } }
        return violations
    }

    /** Text of the parenthesised argument list whose `(` is at [openParen]. */
    private fun balancedArguments(code: String, openParen: Int): String {
        var depth = 0
        for (i in openParen until code.length) {
            when (code[i]) {
                '(' -> depth++
                ')' -> if (--depth == 0) return code.substring(openParen, i + 1)
            }
        }
        return code.substring(openParen)
    }

    /** Drops `//` and `/* */` comments, keeping string literals (a string is a route, a comment is not). */
    private fun stripComments(source: String): String {
        val out = StringBuilder()
        var i = 0
        var inString = false
        while (i < source.length) {
            val c = source[i]
            when {
                inString -> {
                    out.append(c)
                    if (c == '\\' && i + 1 < source.length) out.append(source[++i])
                    else if (c == '"') inString = false
                }
                c == '"' -> { inString = true; out.append(c) }
                source.startsWith("//", i) -> while (i < source.length && source[i] != '\n') i++
                source.startsWith("/*", i) -> {
                    val end = source.indexOf("*/", i + 2)
                    i = if (end < 0) source.length else end + 1
                }
                else -> out.append(c)
            }
            i++
        }
        return out.toString()
    }
}

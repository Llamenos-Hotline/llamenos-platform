package org.llamenos.hotline.logging

import android.util.Log
import org.llamenos.hotline.BuildConfig
import org.llamenos.hotline.api.ApiException

/**
 * The one place every app log call goes through (#3916, release logcat decision).
 *
 * **Release builds may log only fixed text, exception class names and HTTP status
 * codes.** Never identifiers (hub, user, call or device ids), response bodies,
 * exception messages or stack traces — decoder and API exceptions can quote their
 * input, so their messages count as response content. adb access and bug reports
 * can read this app's logcat even though other apps cannot.
 *
 * The contract is enforced by the API shape, not by ProGuard stripping:
 * - [message] is FIXED TEXT ONLY — a string literal, never an interpolation.
 * - [detail] carries anything dynamic (ids, counts, server messages). It is logged
 *   in debug builds and dropped in release.
 * - [cause] is rendered in release as its class name, plus the HTTP status code for
 *   [ApiException] — never its message, never a stack trace. Debug builds log the
 *   full throwable.
 *
 * Third-party logcat writers are handled too. [init], called once from
 * [org.llamenos.hotline.LlamenosApp.onCreate], switches off OkHttp's `java.util.logging`
 * loggers and the Linphone SDK's logcat output. OkHttp also needs rules in
 * `proguard-rules.pro`: the loggers' names have to survive minification, and its
 * `Platform.log()` calls `android.util.Log` without going through any logger.
 *
 * Two checks fail the build: `ReleaseLogcatGuardTest`, when main sources write to logcat
 * other than through AppLog or pass it a dynamic tag or message; and the
 * `checkReleaseOkHttpLogcat` Gradle task, when minified OkHttp can still reach logcat.
 */
object AppLog {

    /**
     * The JUL loggers OkHttp's Android artifact configures, from
     * `okhttp3.internal.platform.android.AndroidLog.knownLoggers` (okhttp-android 5.3.2).
     * Each gets its OWN level and its own logcat handler with `useParentHandlers = false`,
     * so silencing the `okhttp3` root alone leaves the children logging. Every one must be
     * set to OFF.
     *
     * Apart from MockWebServer's, OkHttp builds these names at run time from
     * `OkHttpClient` (its package and its class), `Http2` and `TaskRunner`, so
     * `proguard-rules.pro` keeps those three class names. `checkReleaseOkHttpLogcat` fails
     * when an OkHttp upgrade changes the set.
     */
    private val OKHTTP_LOGGERS = listOf(
        "okhttp3",
        "okhttp3.OkHttpClient",
        "okhttp3.internal.http2.Http2",
        "okhttp3.internal.concurrent.TaskRunner",
        "okhttp3.mockwebserver.MockWebServer",
    )

    /** Test hook: captures what would reach logcat instead of writing it. */
    internal var sink: ((priority: Int, tag: String, message: String, cause: Throwable?) -> Unit)? = null

    /** Test hook: null follows [BuildConfig.DEBUG]; tests force either build's behaviour. */
    internal var debugOverride: Boolean? = null

    private val debug: Boolean get() = debugOverride ?: BuildConfig.DEBUG

    /** Debug-only detail. Release builds emit nothing at this level. */
    fun d(tag: String, message: String, detail: String? = null) {
        if (!debug) return
        write(Log.DEBUG, tag, withDetail(message, detail), null)
    }

    fun i(tag: String, message: String, detail: String? = null, cause: Throwable? = null) =
        log(Log.INFO, tag, message, detail, cause)

    fun w(tag: String, message: String, detail: String? = null, cause: Throwable? = null) =
        log(Log.WARN, tag, message, detail, cause)

    fun e(tag: String, message: String, detail: String? = null, cause: Throwable? = null) =
        log(Log.ERROR, tag, message, detail, cause)

    /**
     * Install the third-party logcat policy. Call once at process start, before any
     * Linphone core is created.
     */
    fun init() {
        if (!debug) {
            silenceOkHttpForRelease()
        }
        // The Linphone SDK (belle-sip / mediastreamer) writes its own logcat output,
        // including SIP messages and credentials-adjacent detail. This is the SDK's
        // switch for it: full detail in debug, nothing in release.
        //
        // Best-effort, and guarded: Factory.instance() loads the native library, which
        // may be absent (JVM unit tests, a device missing the packaged .so). Before this
        // facade the first Factory.instance() call ran inside LinphoneService.initialize()'s
        // try/catch; moving it to startup must not move it OUTSIDE that protection, or a
        // missing library would crash the process at onCreate. The app stays usable without
        // in-app calling, so a failure to silence the SDK is not a failure to start.
        try {
            org.linphone.core.Factory.instance().enableLogcatLogs(debug)
        } catch (e: Throwable) {
            // Native library unavailable — there is no SDK logcat output to silence.
        }
    }

    /**
     * Silence OkHttp's `java.util.logging` tree in release.
     *
     * On Android, Gradle resolves `com.squareup.okhttp3:okhttp` to the **okhttp-android**
     * artifact (not okhttp-jvm). Its `AndroidLog.enable()` attaches a logcat handler
     * (`AndroidLogHandler`) to each logger in [OKHTTP_LOGGERS] and sets that logger's level
     * from `Log.isLoggable` — overriding any level set earlier. It runs when OkHttp's
     * platform is first built: via the androidx.startup `PlatformInitializer` the artifact
     * registers (before [android.app.Application.onCreate]), and on the first
     * `Platform.get()`. So the levels must be set AFTER that initialisation, and on EVERY
     * configured logger — a parent's OFF does not suppress a child that carries its own
     * level and handler.
     *
     * Levels do not cover `Platform.log()`, whose Android implementations write to
     * `android.util.Log` directly; release builds remove those calls (`proguard-rules.pro`).
     */
    private fun silenceOkHttpForRelease() {
        // Force the platform (and thus AndroidLog.enable()) to initialise first, so the
        // levels below are the last word rather than something enable() later resets.
        // Idempotent: Platform caches its instance, so this never re-runs enable().
        okhttp3.internal.platform.Platform.get()
        for (name in OKHTTP_LOGGERS) {
            java.util.logging.Logger.getLogger(name).level = java.util.logging.Level.OFF
        }
    }

    private fun log(priority: Int, tag: String, message: String, detail: String?, cause: Throwable?) {
        if (debug) {
            write(priority, tag, withDetail(message, detail), cause)
        } else {
            // Release: fixed text plus the exception's class name (and HTTP status for
            // ApiException). The throwable itself is never handed to Log — that would
            // print its message and stack trace.
            write(priority, tag, releaseMessage(message, cause), null)
        }
    }

    private fun withDetail(message: String, detail: String?): String =
        if (detail != null) "$message: $detail" else message

    private fun releaseMessage(message: String, cause: Throwable?): String {
        if (cause == null) return message
        // javaClass.name, not simpleName: an anonymous class's simpleName is empty.
        val name = cause.javaClass.name.substringAfterLast('.')
        val http = if (cause is ApiException) " HTTP ${cause.code}" else ""
        return "$message [$name$http]"
    }

    private fun write(priority: Int, tag: String, message: String, cause: Throwable?) {
        val capture = sink
        if (capture != null) {
            capture(priority, tag, message, cause)
            return
        }
        if (cause != null) {
            when (priority) {
                Log.DEBUG -> Log.d(tag, message, cause)
                Log.INFO -> Log.i(tag, message, cause)
                Log.WARN -> Log.w(tag, message, cause)
                else -> Log.e(tag, message, cause)
            }
        } else {
            Log.println(priority, tag, message)
        }
    }
}

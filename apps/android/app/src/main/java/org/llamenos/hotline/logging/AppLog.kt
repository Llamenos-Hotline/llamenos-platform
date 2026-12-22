package org.llamenos.hotline.logging

import android.util.Log
import org.llamenos.hotline.BuildConfig

/**
 * The one place every app log call goes through (#3916, release logcat decision).
 *
 * **Release builds may log only fixed text, exception class names and HTTP status
 * codes.** Never identifiers (hub, user, call or device ids), response bodies,
 * exception messages or stack traces — decoder and API exceptions can quote their
 * input, so their messages count as response content. adb access and bug reports
 * can read this app's logcat even though other apps cannot.
 *
 * Crash reports follow the same rule: see [org.llamenos.hotline.CrashReporter].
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
 * [org.llamenos.hotline.LlamenosApp.onCreate], switches off the Linphone SDK's logcat
 * output. R8 rules in `proguard-rules.pro` remove OkHttp's and UnifiedPush's calls to
 * `android.util.Log` from release builds, and every `Log` call that passes a Throwable,
 * whoever makes it.
 *
 * Three checks fail the build: `ReleaseLogcatGuardTest`, when main sources write to logcat
 * other than through AppLog or pass it a dynamic tag or message; the
 * `checkReleaseLibraryLogcat` Gradle task, when a minified OkHttp or UnifiedPush can still
 * write to logcat; and `checkReleaseApkLogcat`, when the release APK passes a Throwable to
 * `Log` or has lost AppLog's output.
 */
object AppLog {

    /** Test hook: captures what would reach logcat instead of writing it. */
    internal var sink: ((priority: Int, tag: String, message: String, cause: Throwable?) -> Unit)? = null

    /** Test hook: null follows [BuildConfig.DEBUG]; tests force either build's behaviour. */
    internal var debugOverride: Boolean? = null

    internal val debug: Boolean get() = debugOverride ?: BuildConfig.DEBUG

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
     * Set the Linphone SDK's logcat policy. Call once at process start, before any
     * Linphone core is created.
     */
    fun init() {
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
        return "$message [${cause.releaseDescription(name)}]"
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

/**
 * What an uncaught exception's next handler (in the end Android's, which prints it and
 * reports it to the system) is given: the exception itself in debug builds, [redacted] in
 * release.
 */
internal fun uncaughtForPlatform(original: Throwable, redacted: RedactedThrowable): Throwable =
    if (AppLog.debug) original else redacted

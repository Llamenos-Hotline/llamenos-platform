package org.llamenos.hotline

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.llamenos.hotline.crypto.CacheKeys
import org.llamenos.hotline.crypto.KeyValueStore
import org.llamenos.hotline.logging.RedactedThrowable
import org.llamenos.hotline.logging.uncaughtForPlatform
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.TimeUnit
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Captures uncaught exceptions to app-private storage, and can upload them to a
 * GlitchTip/Sentry-compatible endpoint.
 *
 * A report follows the release-log rule (#3916) in every build. It holds the time, the
 * device model, the Android and app versions, and for the exception and its whole cause and
 * suppressed chain: class names, HTTP status codes and stack frames. It never holds an
 * exception message or a thread name.
 *
 * Every uncaught exception is written to `files/crash-reports/` (the newest
 * [MAX_CRASH_FILES] are kept), whether or not the user has consented; consent gates upload
 * only. A report is deleted once uploaded. Upload needs both [crashReportingEnabled] and a
 * DSN from [setSentryDsn]; the app sets neither yet, so nothing is uploaded.
 *
 * The exception then goes to the handler that was there before, Android's. Release builds
 * hand it the same message-free copy, so what it reports to the system holds no message.
 *
 * Android's logcat line does not follow the rule everywhere. An exception thrown out of a
 * thread is logged, message included, before any app handler runs, and an app cannot prevent
 * that. An uncaught coroutine exception reaches this handler first from Android 9 (API 28),
 * so there the line is message-free; on Android 8 the coroutines library logs the original.
 */
@Singleton
class CrashReporter @Inject constructor(
    @ApplicationContext private val context: Context,
    private val keystoreService: KeyValueStore,
) {

    private var previousHandler: Thread.UncaughtExceptionHandler? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val prefs: SharedPreferences? by lazy {
        try {
            val masterKey = try {
                // Request StrongBox hardware security module backing where available.
                androidx.security.crypto.MasterKey.Builder(context)
                    .setKeyScheme(androidx.security.crypto.MasterKey.KeyScheme.AES256_GCM)
                    .setRequestStrongBoxBacked(true)
                    .build()
            } catch (_: Exception) {
                // StrongBox not available on this device — fall back to TEE-backed key.
                androidx.security.crypto.MasterKey.Builder(context)
                    .setKeyScheme(androidx.security.crypto.MasterKey.KeyScheme.AES256_GCM)
                    .build()
            }
            androidx.security.crypto.EncryptedSharedPreferences.create(
                context,
                PREFS_NAME,
                masterKey,
                androidx.security.crypto.EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                androidx.security.crypto.EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            )
        } catch (_: Exception) {
            // Keystore unavailable — fail safe. Do not fall back to plaintext storage.
            // Crash reporting will be disabled until the device Keystore is available.
            null
        }
    }

    /**
     * Whether the user has consented to sending crash reports.
     * Default: false (opt-in).
     */
    var crashReportingEnabled: Boolean
        get() = prefs?.getBoolean(KEY_CONSENT, false) ?: false
        set(value) { prefs?.edit()?.putBoolean(KEY_CONSENT, value)?.apply() }

    /**
     * Install as the default uncaught exception handler.
     * Chains to the previous handler (Android's default) after writing the report.
     */
    fun install() {
        // Earlier versions wrote exception messages into their reports. A message cannot be
        // told apart from the rest of the text reliably, and none was ever uploaded, so the
        // old reports are deleted rather than rewritten.
        File(context.filesDir, MESSAGE_BEARING_CRASH_DIR).deleteRecursively()

        previousHandler = Thread.getDefaultUncaughtExceptionHandler()
        val unavailable = RedactedThrowable.unavailable()

        Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
            // Throwable, not Exception: a crash may be an OutOfMemoryError, and the chain
            // below must still run.
            val redacted = try {
                RedactedThrowable.of(throwable)
            } catch (_: Throwable) {
                unavailable
            }
            try {
                writeCrashLog(redacted)
            } catch (_: Throwable) {
                // If crash logging itself fails, don't recurse
            }

            // Chain to previous handler (Android's default kills the process)
            previousHandler?.uncaughtException(thread, uncaughtForPlatform(throwable, redacted))
        }
    }

    /**
     * Get stored crash logs, newest first.
     * Returns at most [MAX_CRASH_FILES] entries.
     */
    fun getCrashLogs(): List<File> {
        return crashDir().listFiles()
            ?.sortedByDescending { it.lastModified() }
            ?.take(MAX_CRASH_FILES)
            ?: emptyList()
    }

    /**
     * Delete all stored crash logs.
     */
    fun clearCrashLogs() {
        crashDir().listFiles()?.forEach { it.delete() }
    }

    /**
     * Upload any pending crash logs to the configured GlitchTip/Sentry endpoint.
     * Only uploads if [crashReportingEnabled] is true and a DSN is configured.
     * Successfully uploaded logs are deleted after upload.
     *
     * @return the number of reports successfully uploaded
     */
    suspend fun uploadPendingCrashLogs(): Int {
        if (!crashReportingEnabled) return 0

        val dsn = getSentryDsn() ?: return 0
        val logs = getCrashLogs()
        if (logs.isEmpty()) return 0

        val endpoint = parseSentryDsn(dsn) ?: return 0
        var uploaded = 0

        for (log in logs) {
            try {
                val content = log.readText()
                val payload = buildSentryEvent(content)
                val success = sendToSentry(endpoint, payload, dsn)
                if (success) {
                    log.delete()
                    uploaded++
                }
            } catch (_: Exception) {
                // Skip this log, try the next one
            }
        }

        return uploaded
    }

    /**
     * Try to upload pending crash logs in the background.
     * Called from Application.onCreate() — fire and forget.
     */
    fun uploadPendingInBackground() {
        if (!crashReportingEnabled || getCrashLogs().isEmpty()) return

        scope.launch {
            try {
                uploadPendingCrashLogs()
            } catch (_: Exception) {
                // Silently fail — crash reporting should never crash the app
            }
        }
    }

    private fun writeCrashLog(crash: RedactedThrowable) {
        val dir = crashDir()
        dir.mkdirs()

        // Prune old crash files
        val existing = dir.listFiles()?.sortedByDescending { it.lastModified() } ?: emptyList()
        if (existing.size >= MAX_CRASH_FILES) {
            existing.drop(MAX_CRASH_FILES - 1).forEach { it.delete() }
        }

        val timestamp = SimpleDateFormat("yyyy-MM-dd_HH-mm-ss", Locale.US).format(Date())
        val file = File(dir, "crash_$timestamp.txt")

        val sw = StringWriter()
        val pw = PrintWriter(sw)

        pw.println("=== Llamenos Crash Report ===")
        pw.println("Timestamp: ${Date()}")
        pw.println("Device: ${Build.MANUFACTURER} ${Build.MODEL}")
        pw.println("Android: ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
        pw.println("App: ${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})")
        pw.println()
        pw.println(STACK_TRACE_HEADER)
        crash.printStackTrace(pw)
        pw.flush()

        file.writeText(sw.toString())
    }

    /**
     * Get the Sentry/GlitchTip DSN from the hub server configuration.
     * Returns null if no DSN is configured.
     */
    private fun getSentryDsn(): String? {
        return keystoreService.retrieve(CacheKeys.SENTRY_DSN)
    }

    /**
     * Set the Sentry/GlitchTip DSN (called when config is fetched from the hub).
     */
    fun setSentryDsn(dsn: String?) {
        if (dsn.isNullOrBlank()) {
            keystoreService.delete(CacheKeys.SENTRY_DSN)
        } else {
            keystoreService.store(CacheKeys.SENTRY_DSN, dsn)
        }
    }

    /**
     * Parse a Sentry DSN into the store endpoint URL.
     * DSN format: https://<key>@<host>/<project_id>
     * Endpoint: https://<host>/api/<project_id>/store/
     */
    private fun parseSentryDsn(dsn: String): String? {
        return try {
            val url = java.net.URL(dsn)
            val key = url.userInfo ?: return null
            val host = url.host
            val port = if (url.port > 0) ":${url.port}" else ""
            val projectId = url.path.trimStart('/')
            "${url.protocol}://$host$port/api/$projectId/store/?sentry_key=$key&sentry_version=7"
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Build a Sentry-compatible JSON event from a report file. The file holds no exception
     * message, so neither does the event.
     */
    private fun buildSentryEvent(report: String): String {
        val stackTrace = report.substringAfter("$STACK_TRACE_HEADER\n")
        return buildJsonObject {
            put("event_id", UUID.randomUUID().toString().replace("-", ""))
            put("timestamp", SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US).format(Date()))
            put("platform", "java")
            put("level", "fatal")
            put("logger", "CrashReporter")
            put("server_name", "")
            put("release", BuildConfig.VERSION_NAME)
            put("environment", if (BuildConfig.DEBUG) "development" else "production")
            putJsonObject("tags") {
                put("os.name", "Android")
                put("os.version", Build.VERSION.RELEASE)
                put("device.model", "${Build.MANUFACTURER} ${Build.MODEL}")
                put("device.arch", Build.SUPPORTED_ABIS.firstOrNull() ?: "unknown")
            }
            putJsonObject("exception") {
                putJsonArray("values") {
                    // The trace's first line is the class name (and HTTP status).
                    addJsonObject { put("type", stackTrace.substringBefore('\n').trim()) }
                }
            }
            putJsonObject("extra") {
                put("raw_crash_log", stackTrace.take(MAX_UPLOADED_TRACE_CHARS))
            }
        }.toString()
    }

    /**
     * Send the Sentry event payload to the store endpoint.
     */
    private fun sendToSentry(endpoint: String, payload: String, dsn: String): Boolean {
        val client = OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .build()

        val request = Request.Builder()
            .url(endpoint)
            .post(payload.toRequestBody("application/json".toMediaType()))
            .header("Content-Type", "application/json")
            .build()

        return try {
            client.newCall(request).execute().use { response ->
                response.isSuccessful
            }
        } catch (_: Exception) {
            false
        }
    }

    private fun crashDir(): File = File(context.filesDir, CRASH_DIR)

    companion object {
        private const val CRASH_DIR = "crash-reports"
        /** Where versions before #3923 wrote reports that hold exception messages. */
        private const val MESSAGE_BEARING_CRASH_DIR = "crashes"
        private const val MAX_CRASH_FILES = 10
        private const val MAX_UPLOADED_TRACE_CHARS = 8000
        private const val STACK_TRACE_HEADER = "--- Stack Trace ---"
        private const val PREFS_NAME = "crash_reporter_prefs"
        private const val KEY_CONSENT = "crash_reporting_enabled"
    }
}

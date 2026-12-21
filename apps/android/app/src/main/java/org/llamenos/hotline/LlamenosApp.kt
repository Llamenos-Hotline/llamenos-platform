package org.llamenos.hotline

import android.app.Application
import dagger.hilt.android.HiltAndroidApp
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.api.NetworkMonitor
import org.llamenos.hotline.logging.AppLog
import org.llamenos.hotline.service.OfflineQueue
import org.llamenos.hotline.service.ShiftHeartbeat
import org.llamenos.hotline.telephony.LinphoneService
import org.llamenos.hotline.ui.components.SensitiveClipboard
import javax.inject.Inject

@HiltAndroidApp
class LlamenosApp : Application() {

    @Inject lateinit var crashReporter: CrashReporter
    @Inject lateinit var networkMonitor: NetworkMonitor
    @Inject lateinit var offlineQueue: OfflineQueue
    @Inject lateinit var apiService: ApiService
    @Inject lateinit var linphoneService: LinphoneService
    @Inject lateinit var shiftHeartbeat: ShiftHeartbeat

    override fun onCreate() {
        super.onCreate()
        instance = this

        // Release logcat policy (#3916): silence OkHttp's JUL tree and the Linphone
        // SDK's own logcat output before any core is created. App log calls go
        // through AppLog, which enforces the same decision per call.
        AppLog.init()

        crashReporter.install()
        // A copied clip outlives the process that copied it; finish expiring it (#3169)
        SensitiveClipboard.of(this).recoverAfterProcessDeath()
        networkMonitor.start()
        linphoneService.initialize()

        // Wire offline queue: set apiService reference and start connectivity monitoring
        offlineQueue.apiService = apiService
        apiService.offlineQueue = offlineQueue
        offlineQueue.startMonitoring()

        // Keep every clock-in alive while the device is unlocked (#2886)
        shiftHeartbeat.start()

        // Upload pending crash logs if user has consented (fire-and-forget)
        crashReporter.uploadPendingInBackground()
    }

    companion object {
        lateinit var instance: LlamenosApp
            private set
    }
}

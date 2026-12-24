package org.llamenos.hotline.crypto

import android.content.Context
import android.os.Process
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton

/**
 * What [CryptoService.lock] does when the native session will not clear its device keys
 * (#4065). They may still be in this process's memory, so the app must not show itself as
 * locked. It ends the process instead, and the OS reclaims the memory the keys are in.
 */
fun interface HardLock {
    /** Ends the process. Never returns. */
    fun endProcess()
}

/**
 * The app's [HardLock]. It records why the app closed ([LockFailureNotice]) before ending the
 * process, and the next launch tells the user. A notice shown before the process ends would
 * go down with it.
 */
@Singleton
class ProcessHardLock @Inject constructor(
    @ApplicationContext private val context: Context,
) : HardLock {
    override fun endProcess() {
        LockFailureNotice.record(context)
        Process.killProcess(Process.myPid())
    }
}

/**
 * Whether the app last closed because a lock could not clear the device keys. Written
 * synchronously ([android.content.SharedPreferences.Editor.commit]), because the process ends
 * right after. Holds no key material and nothing about the user.
 */
object LockFailureNotice {
    private const val PREFS = "lock_failure_notice"
    private const val KEY_CLOSED = "closed_because_lock_failed"

    fun record(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY_CLOSED, true).commit()
    }

    /** Whether to tell the user. Answers `true` once per recorded failure, then forgets it. */
    fun consume(context: Context): Boolean {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        if (!prefs.getBoolean(KEY_CLOSED, false)) return false
        prefs.edit().remove(KEY_CLOSED).commit()
        return true
    }
}

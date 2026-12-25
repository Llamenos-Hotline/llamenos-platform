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
 *
 * [kill] ends the process. Tests replace only it, so the recording they check is the app's.
 */
@Singleton
class ProcessHardLock internal constructor(
    private val context: Context,
    private val kill: () -> Unit,
) : HardLock {
    @Inject
    constructor(@ApplicationContext context: Context) : this(context, { Process.killProcess(Process.myPid()) })

    override fun endProcess() {
        LockFailureNotice.record(context)
        kill()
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
        prefs(context).edit().putBoolean(KEY_CLOSED, true).commit()
    }

    /**
     * Whether there is a failure to tell the user about. Reading it forgets nothing: the
     * notice stays recorded until the user dismisses it ([clear]), so a launch that dies
     * before they have seen it shows it again on the next one.
     */
    fun isRecorded(context: Context): Boolean = prefs(context).getBoolean(KEY_CLOSED, false)

    /** The user has dismissed the notice. */
    fun clear(context: Context) {
        prefs(context).edit().remove(KEY_CLOSED).commit()
    }

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}

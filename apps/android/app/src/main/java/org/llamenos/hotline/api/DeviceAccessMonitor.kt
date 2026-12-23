package org.llamenos.hotline.api

import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import org.llamenos.hotline.crypto.KeyValueStore
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Notices when the server stops accepting this device (#3945).
 *
 * A revoked device's signing key authenticates nothing: the server answers every
 * request it signs with 401. Since #2173 a 401 is always the server refusing the
 * credentials; an auth backend it cannot reach answers 503. A 401 alone still ends
 * nothing here, because the server also answers 401 to a fresh identity it does
 * not know yet: one created before an admin adds it, or after "continue without
 * enrolling". That identity must keep its keys.
 *
 * History tells the two apart. If the server accepted a key before and now
 * refuses it, that key's access was withdrawn: the device was revoked, or the
 * account was deactivated or removed. The monitor stores the signing key the
 * server last answered with a 2xx on `GET /api/auth/me`. Only that answer counts:
 * the interceptor signs public routes too (`/api/config`), and their 2xx says
 * nothing about whether the server knows the key. It reports a 401 only when the
 * request was signed by that same key, so a new identity never inherits an old
 * acceptance.
 *
 * The monitor decides nothing itself. One 401 can be a replayed token: OkHttp can
 * retry a request whose nonce the server already used. So the collector of
 * [refusals] re-checks with a fresh signed request before it asks the user to
 * sign in again (see DeviceAccessEffect).
 *
 * The stored key lives in the encrypted store, so logout ([KeyValueStore.clear])
 * and a wipe erase it. The in-memory copy may outlive a logout, which is harmless:
 * it only ever matches the key it names, and that key is destroyed with the identity.
 */
@Singleton
class DeviceAccessMonitor @Inject constructor(
    private val store: KeyValueStore,
) {
    private val lock = Any()

    private var acceptedSigner: String? = null
    private var loaded = false

    private val _refusals = MutableSharedFlow<Unit>(
        extraBufferCapacity = 1,
        onBufferOverflow = BufferOverflow.DROP_OLDEST,
    )

    /** One emission per 401 to a request signed by a key the server had accepted. */
    val refusals: SharedFlow<Unit> = _refusals.asSharedFlow()

    /**
     * Record the server's answer to a request to [path] signed by [signer]. Call this
     * only with a real server response; never pass the synthetic 401 the interceptor
     * returns when it could not sign.
     */
    fun record(status: Int, signer: String, path: String) {
        val refused = synchronized(lock) {
            load()
            when (status) {
                in 200..299 -> {
                    if (path == ACCEPTING_PATH && acceptedSigner != signer) {
                        acceptedSigner = signer
                        store.store(KEY_ACCEPTED_SIGNER, signer)
                    }
                    false
                }
                401 -> acceptedSigner == signer
                else -> false
            }
        }
        if (refused) _refusals.tryEmit(Unit)
    }

    private fun load() {
        if (loaded) return
        acceptedSigner = store.retrieve(KEY_ACCEPTED_SIGNER)
        loaded = true
    }

    companion object {
        /** The authenticated route whose 2xx proves the server knows the signing key. */
        const val ACCEPTING_PATH = "/api/auth/me"

        /** The signing key the server last accepted. Cleared with the rest of the store. */
        const val KEY_ACCEPTED_SIGNER = "accepted-signing-pubkey"
    }
}

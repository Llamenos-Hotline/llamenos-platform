package org.llamenos.hotline.hub

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.SerializationException
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.crypto.CryptoException
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.logging.AppLog
import org.llamenos.hotline.model.Hub
import org.llamenos.protocol.HubKeyEnvelopeResponse
import java.io.IOException
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Orchestrates hub switching. Injects ActiveHubState and ApiService independently;
 * does not create a circular dependency because neither ApiService nor ActiveHubState
 * owns the other.
 */
@Singleton
class HubRepository @Inject constructor(
    private val apiService: ApiService,
    private val cryptoService: CryptoService,
    private val activeHubState: ActiveHubState,
    private val webSocketService: WebSocketService,
) {

    /**
     * Wrapped hub-key envelopes for every hub whose key is currently loaded in Rust.
     *
     * The Rust store has no per-hub removal, so evicting one hub's key means clearing
     * them all and re-unwrapping the survivors from here — locally, with no network.
     * The envelopes are HPKE-wrapped to this device's key; holding them exposes nothing
     * the server does not already serve this device.
     */
    private val heldEnvelopes = mutableMapOf<String, HubKeyEnvelopeResponse>()
    private val keyCacheMutex = Mutex()

    /** Outcome of fetching one hub's key envelope. */
    private sealed interface KeyFetch {
        data class Fetched(val envelope: HubKeyEnvelopeResponse) : KeyFetch
        /** 403/404: not a member any more, or excluded from the current key. */
        data object Revoked : KeyFetch
        /** Network, auth or server failure — the cached key, if any, is kept. */
        data object Unavailable : KeyFetch
    }

    /**
     * Switch to a different hub.
     *
     * 1. Persist the new active hub ID via ActiveHubState immediately so the UI updates without delay.
     * 2. Refresh the hub key. Failures do not block the switch — the hub key is only required
     *    for E2EE operations, not for hub switching itself.
     */
    suspend fun switchHub(hubId: String) {
        // Set active hub first — UI should update immediately, key fetch is secondary.
        activeHubState.setActiveHub(hubId)
        refreshHubKey(hubId)
    }

    /**
     * Switch to [hubId] only if the server lists it among the user's hubs. Returns whether
     * it switched.
     *
     * For a hub named by something the server did not sign — a call notification built from
     * a VoIP push, which travels in the clear through the push distributor. When the list
     * cannot be read (offline, or the app is still locked and cannot sign the request) the
     * hub is left alone: a tap that cannot be checked opens the app and switches nothing.
     */
    suspend fun switchToMemberHub(hubId: String): Boolean {
        val hubs = try {
            apiService.getHubs().hubs
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            AppLog.w(TAG, "hub list unavailable; not switching to a notification's hub", cause = e)
            return false
        }
        if (hubs.none { it.id == hubId }) {
            AppLog.w(TAG, "notification named a hub the user is not a member of; not switching")
            return false
        }
        switchHub(hubId)
        return true
    }

    /**
     * Fetch [hubId]'s current key and replace the cached one.
     *
     * Always asks the server: a cached key may predate a rotation, and a member removed
     * from the hub must not keep it. A 403 (no longer a member) or 404 (excluded from the
     * current key's envelopes) evicts the cached key; a network failure is retried and,
     * if it persists, leaves the cached key in place.
     */
    suspend fun refreshHubKey(hubId: String) {
        applyFetches(mapOf(hubId to fetchHubKey(hubId)))
    }


    /**
     * Refresh the keys of every hub in [hubs] — the server's authoritative member-hub
     * list — and evict the key of any held hub that is no longer on it.
     */
    suspend fun loadAllHubKeys(hubs: List<Hub>) {
        webSocketService.syncMemberHubs(hubs.map { it.id })
        val fetched = coroutineScope {
            hubs.map { hub -> async { hub.id to fetchHubKey(hub.id) } }.awaitAll().toMap()
        }
        val dropped = keyCacheMutex.withLock { heldEnvelopes.keys - fetched.keys }
        applyFetches(fetched + dropped.associateWith { KeyFetch.Revoked })
    }

    private suspend fun fetchHubKey(hubId: String): KeyFetch {
        var attempt = 0
        while (true) {
            try {
                return KeyFetch.Fetched(apiService.getHubKey(hubId))
            } catch (e: ApiException) {
                // 5xx/429 were already retried by RetryInterceptor.
                if (e.code == 403 || e.code == 404) {
                    AppLog.w(TAG, "hub key revoked", detail = "hub=$hubId", cause = e)
                    return KeyFetch.Revoked
                }
                AppLog.w(TAG, "hub key unavailable", detail = "hub=$hubId", cause = e)
                return KeyFetch.Unavailable
            } catch (e: SerializationException) {
                AppLog.w(TAG, "hub key unreadable", detail = "hub=$hubId", cause = e)
                return KeyFetch.Unavailable
            } catch (e: IOException) {
                if (attempt >= KEY_FETCH_RETRIES) {
                    AppLog.w(TAG, "hub key unavailable", detail = "hub=$hubId", cause = e)
                    return KeyFetch.Unavailable
                }
            }
            delay(KEY_FETCH_BACKOFF_MS shl attempt)
            attempt++
        }
    }

    /** Load fetched keys and evict revoked ones, as one step against the Rust store. */
    private suspend fun applyFetches(results: Map<String, KeyFetch>) = keyCacheMutex.withLock {
        for ((hubId, result) in results) {
            if (result is KeyFetch.Fetched && unwrap(hubId, result.envelope)) {
                heldEnvelopes[hubId] = result.envelope
            }
        }
        val revoked = results.filterValues { it == KeyFetch.Revoked }.keys
        if (revoked.isEmpty()) return@withLock
        heldEnvelopes.keys.removeAll(revoked)
        cryptoService.clearHubKeysOnly()
        val survivors = heldEnvelopes.toMap()
        heldEnvelopes.clear()
        for ((hubId, envelope) in survivors) {
            if (unwrap(hubId, envelope)) heldEnvelopes[hubId] = envelope
        }
    }

    private suspend fun unwrap(hubId: String, envelope: HubKeyEnvelopeResponse): Boolean =
        try {
            cryptoService.loadHubKey(hubId, envelope)
            true
        } catch (e: CryptoException) {
            // Locked, or an envelope this device cannot open.
            AppLog.w(TAG, "hub key not loaded", detail = "hub=$hubId", cause = e)
            false
        }

    /**
     * Give a signed-in user a hub to browse (#1340), from the hubs the server says they
     * belong to. Runs when the unlocked app opens and on the dashboard's pull-to-refresh
     * (a hub admin may have added the user since). Browsing context only: it never
     * replaces a hub the user chose and still belongs to, and it runs in the foreground,
     * never from a background event.
     *
     * The outcome is recorded on [ActiveHubState.membership]: a list that could not be
     * read leaves the current choice alone, and is a failure hub-owned screens report —
     * never "the user belongs to no hub" (#2565).
     */
    suspend fun selectInitialHub() {
        activeHubState.beginMembershipLoad()
        loadMembership()
    }

    /**
     * Keep the persisted hub if the user is still a member of it; otherwise select their
     * first hub, or none if they belong to none. Membership is then known.
     */
    suspend fun loadInitialHub(hubs: List<Hub>) {
        // Relay events must arrive from every member hub, not only the one being browsed.
        webSocketService.syncMemberHubs(hubs.map { it.id })
        activeHubState.awaitHydrated()
        val current = activeHubState.activeHubId.value
        if (current == null || hubs.none { it.id == current }) {
            val first = hubs.firstOrNull()
            when {
                first != null -> switchHub(first.id)
                current != null -> activeHubState.clearActiveHub()
            }
        }
        activeHubState.recordMembershipLoaded()
    }

    /** Read the hub list and reconcile the active hub against it, or record why not. */
    private suspend fun loadMembership() {
        val hubs = try {
            apiService.getHubs().hubs
        } catch (e: CancellationException) {
            // The session cancelled the load (it ended, or a newer one started): nothing failed.
            throw e
        } catch (e: Exception) {
            // Unreachable, refused, unregistered, or an unreadable answer: either way the
            // server has not said which hubs the user belongs to.
            AppLog.w(TAG, "hub list unavailable; active hub unchanged", cause = e)
            activeHubState.recordMembershipFailed(e)
            return
        }
        loadInitialHub(hubs)
    }

    private companion object {
        const val TAG = "HubRepository"
        /** Retries after the first attempt for a network failure fetching a hub key. */
        const val KEY_FETCH_RETRIES = 2
        const val KEY_FETCH_BACKOFF_MS = 1_000L
    }

    /**
     * Ensure an active hub is selected whenever the user lands on the dashboard with
     * no persisted choice — after a fresh login and on session restore (PIN unlock).
     * No-op when a hub is already selected (restored from DataStore, or chosen by the
     * user in Hub Management).
     *
     * A hub-list failure leaves the dashboard hub-less until the user picks a hub or a
     * later attempt succeeds, and is recorded so hub-owned screens report it (#2565).
     */
    suspend fun ensureInitialHub() {
        if (activeHubState.activeHubId.value != null) return
        loadMembership()
    }
}

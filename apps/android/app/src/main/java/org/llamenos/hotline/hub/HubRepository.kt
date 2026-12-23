package org.llamenos.hotline.hub

import kotlinx.coroutines.CancellationException
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.logging.AppLog
import org.llamenos.hotline.model.Hub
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
    private val activeHubState: ActiveHubState,
    private val webSocketService: WebSocketService,
) {

    /**
     * Switch to a different hub: persist the new active hub ID via ActiveHubState so the
     * UI updates immediately. Browsing context only — key material is per hub and follows
     * each member hub's chain whatever hub is on screen (#2961), so nothing is loaded here.
     */
    suspend fun switchHub(hubId: String) {
        activeHubState.setActiveHub(hubId)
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
     * Follow the server's authoritative member-hub list: relay events must arrive from
     * every member hub, not only the one being browsed (multi-hub axiom).
     */
    fun syncMemberHubs(hubs: List<Hub>) {
        webSocketService.syncMemberHubs(hubs.map { it.id })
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

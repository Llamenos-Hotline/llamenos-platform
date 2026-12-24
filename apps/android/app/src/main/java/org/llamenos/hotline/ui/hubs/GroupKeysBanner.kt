package org.llamenos.hotline.ui.hubs

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import org.llamenos.hotline.R
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.hotline.hub.GroupKeysService
import org.llamenos.hotline.hub.HubChainService
import org.llamenos.hotline.logging.AppLog
import org.llamenos.hotline.model.LlamenosEvent
import javax.inject.Inject

/** What the group-keys banner shows for one hub (#2961). */
sealed interface GroupKeysNotice {
    /** Grants this device refused, by their closed codes (A2): never skipped silently. */
    data class GrantRefused(val count: Int, val codes: List<String>) : GroupKeysNotice

    /** The keyring has loaded the hub and holds no epoch in it (Model 5, #1105). */
    data object WaitingForAdmin : GroupKeysNotice

    /**
     * Epochs this device made whose grants the server has not stored (#2961): the
     * rotation is not finished. The outbox keeps them and the grant job retries.
     */
    data class GrantsPending(val groups: Int) : GroupKeysNotice

    /**
     * Members this device signed out because the server reported them erased (#2961
     * Model 3). Who is erased is the server's word; this notice is the record of it a
     * server cannot suppress. Shown beside, never instead of, the notice from [of].
     */
    data class ErasureRevoked(val members: List<String>) : GroupKeysNotice

    /**
     * The key work this device's jobs left unfinished in the hub (invariant 4: a stall is
     * stated, with who it waits on): members waiting for a device that supports the
     * current encryption, epochs the current escrow key does not cover, grants the crate
     * refused (by code), groups whose rotation is pending, and headers still to be
     * re-wrapped. Desktop's admin lines. Shown beside, never instead of, the notice from [of].
     */
    data class AdminWork(
        val waitingMembers: Int,
        val escrowRotated: Int,
        val refused: Int,
        val refusedCodes: List<String>,
        val rotationPending: Int,
        val rewrapPending: Int,
    ) : GroupKeysNotice

    /**
     * A write was refused with `epoch_memberless` and the chain has not moved since (#3725,
     * wire spec §5.6): the hub has no admin, so no write of a user is sealed (a caller's
     * messages on existing threads still are) until a member who can manage roles gives an
     * existing member an admin role. Shown beside, never instead of, the notice from [of].
     */
    data object AdminMemberless : GroupKeysNotice

    companion object {
        /** The no-admin notice for [hubId], or null when no write there was refused for it. */
        fun adminMemberless(hubId: String, memberless: Set<String>): AdminMemberless? =
            AdminMemberless.takeIf { hubId in memberless }

        /** `unreachable` reason: the member has no device that supports the current encryption. */
        const val NO_DEVICE_KEY = "no_device_key"

        /** `unreachable` reason: the epoch was made under an escrow key since changed or removed. */
        const val ESCROW_ROTATED = "escrow_rotated"

        /** The admin-work notice for [hubId], or null when no job left anything unfinished there. */
        fun adminWork(hubId: String, work: Map<String, GroupKeysService.PendingWork>): AdminWork? {
            val w = work[hubId] ?: return null
            val refused = w.unreachable.filter { it.reason != NO_DEVICE_KEY && it.reason != ESCROW_ROTATED }
            val notice = AdminWork(
                waitingMembers = w.unreachable.filter { it.reason == NO_DEVICE_KEY }.map { it.user }.toSet().size,
                escrowRotated = w.unreachable.count { it.reason == ESCROW_ROTATED },
                refused = refused.size,
                refusedCodes = refused.map { it.reason }.distinct(),
                rotationPending = w.rotationPending.size,
                rewrapPending = w.rewrapPending,
            )
            val empty = notice.waitingMembers == 0 && notice.escrowRotated == 0 && notice.refused == 0 &&
                notice.rotationPending == 0 && notice.rewrapPending == 0
            return if (empty) null else notice
        }

        /** The erasure notice for [hubId], or null when this device revoked no one on one. */
        fun erasure(hubId: String, revoked: Map<String, List<String>>): ErasureRevoked? =
            revoked[hubId]?.takeIf { it.isNotEmpty() }?.let(::ErasureRevoked)

        /** A member's pubkey as the notice names it: enough hex to tell members apart. */
        fun shortKey(pubkey: String): String = pubkey.take(8) + "…"

        fun waiting(
            hubId: String,
            held: Map<String, List<GroupKeysService.HeldEpoch>>,
            required: Map<String, List<GroupKeysService.HeldEpoch>>,
        ): WaitingForAdmin? {
            val epochs = held[hubId] ?: return null
            val needed = required[hubId].orEmpty()
            if (needed.isEmpty()) return if (epochs.isEmpty()) WaitingForAdmin else null
            val heldKeys = epochs.map { it.group to it.epoch }.toSet()
            return if (needed.any { (it.group to it.epoch) !in heldKeys }) WaitingForAdmin else null
        }

        /**
         * The notice for [hubId], or null when there is nothing to say. A refused grant
         * comes first, then grants awaiting upload. "Waiting" needs the hub to have been
         * loaded: a hub the keyring has not seen yet is not a hub without keys.
         */
        fun of(
            hubId: String,
            alerts: Map<String, List<GroupKeysService.KeyAlert>>,
            held: Map<String, List<GroupKeysService.HeldEpoch>>,
            awaitingGrants: Map<String, Set<String>> = emptyMap(),
            required: Map<String, List<GroupKeysService.HeldEpoch>> = emptyMap(),
        ): GroupKeysNotice? {
            val refused = alerts[hubId].orEmpty()
            if (refused.isNotEmpty()) return GrantRefused(refused.size, refused.map { it.code }.distinct())
            val ungranted = awaitingGrants[hubId].orEmpty()
            if (ungranted.isNotEmpty()) return GrantsPending(ungranted.size)
            return waiting(hubId, held, required)
        }
    }
}

/**
 * The active hub and every hub's keyring state, for [GroupKeysBanner] — and the
 * hub-keys doorbell that keeps that keyring current mid-session (#2961, #2831).
 *
 * `KIND_HUB_KEYS` rings when a hub's chain gains a link (a rotation, a new group, a
 * member leaving) or grants are stored for it. Each ring re-verifies THAT hub's chain;
 * the verification re-adopts this device's grants ([GroupKeysService.sync]), so a new
 * epoch is held on the event, never at the next unlock. Every member hub's ring is
 * handled, whichever hub is on screen (multi-hub routing axiom).
 */
@HiltViewModel
class GroupKeysViewModel @Inject constructor(
    private val groupKeys: GroupKeysService,
    activeHubState: ActiveHubState,
    webSocketService: WebSocketService,
    hubChain: HubChainService,
) : ViewModel() {
    val activeHubId: StateFlow<String?> = activeHubState.activeHubId
    val keyAlerts: StateFlow<Map<String, List<GroupKeysService.KeyAlert>>> = groupKeys.keyAlerts
    val heldEpochs: StateFlow<Map<String, List<GroupKeysService.HeldEpoch>>> = groupKeys.heldEpochs
    val requiredEpochs: StateFlow<Map<String, List<GroupKeysService.HeldEpoch>>> = groupKeys.requiredEpochs
    val awaitingGrants: StateFlow<Map<String, Set<String>>> = groupKeys.awaitingGrants
    val erasureRevoked: StateFlow<Map<String, List<String>>> = groupKeys.erasureRevoked
    val pendingWork: StateFlow<Map<String, GroupKeysService.PendingWork>> = groupKeys.pendingWork
    val adminMemberless: StateFlow<Set<String>> = groupKeys.adminMemberless

    /** The admin has read [hubId]'s erasure-revoke notice; until then it survives a lock and a restart. */
    fun dismissErasureRevoked(hubId: String) = groupKeys.dismissErasureRevoked(hubId)

    init {
        viewModelScope.launch {
            webSocketService.typedEvents.collect { attributed ->
                if (attributed.event !is LlamenosEvent.HubKeysChanged) return@collect
                launch {
                    try {
                        hubChain.reload(attributed.hubId)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        // "Could not check" is not a verdict: the next ring or the sealing
                        // gate verifies again.
                        AppLog.w("GroupKeysViewModel", "could not re-verify after a key change", detail = "hub=${attributed.hubId}", cause = e)
                    }
                }
            }
        }
    }
}

/**
 * The active hub's format-2 keyring, as its user needs to see it (#2961). It shows a
 * **refused grant** (A2): a grant this device was handed failed one of the crate's four
 * checks, so it is shown by its closed code. It also shows **waiting for an admin to
 * finish setup** (Model 5, #1105): this device holds no epoch in the hub yet, so nothing
 * sealed there opens here. And it shows **grants awaiting upload**: an epoch this device
 * made (a rotation) whose grants the server has not stored yet, which the outbox keeps
 * and the grant job retries. On the admin device that signed them, it shows the members
 * it revoked because the server reported them erased — beside, never instead of, the rest.
 * And it shows the key work this device's jobs ([org.llamenos.hotline.hub.AdminJobRunner])
 * could not finish: members it could not grant and why, groups whose rotation is pending,
 * headers still to be re-wrapped — so a hub whose admins use only mobile is never left
 * with a silent stall (invariant 4).
 *
 * Browsing context only. The keyring itself follows every member hub's chain
 * ([GroupKeysService]), whatever hub is on screen.
 */
@Composable
fun GroupKeysBanner(viewModel: GroupKeysViewModel) {
    val hubId by viewModel.activeHubId.collectAsState()
    val alerts by viewModel.keyAlerts.collectAsState()
    val held by viewModel.heldEpochs.collectAsState()
    val required by viewModel.requiredEpochs.collectAsState()
    val awaiting by viewModel.awaitingGrants.collectAsState()
    val revoked by viewModel.erasureRevoked.collectAsState()
    val work by viewModel.pendingWork.collectAsState()
    val memberless by viewModel.adminMemberless.collectAsState()
    val activeHub = hubId
    if (activeHub != null && GroupKeysNotice.adminMemberless(activeHub, memberless) != null) {
        Notice(
            tag = "admin-memberless",
            background = MaterialTheme.colorScheme.errorContainer,
            foreground = MaterialTheme.colorScheme.onErrorContainer,
            title = stringResource(R.string.group_keys_admin_memberless_refusal),
            body = null,
        )
    }
    if (activeHub != null) GroupKeysNotice.erasure(activeHub, revoked)?.let { notice ->
        Notice(
            tag = "erasure-revoked",
            background = MaterialTheme.colorScheme.tertiaryContainer,
            foreground = MaterialTheme.colorScheme.onTertiaryContainer,
            title = stringResource(
                R.string.group_keys_admin_erasure_revoked,
                notice.members.size.toString(),
                notice.members.joinToString(", ") { GroupKeysNotice.shortKey(it) },
            ),
            body = null,
            onDismiss = { viewModel.dismissErasureRevoked(activeHub) },
        )
    }
    if (activeHub != null && GroupKeysNotice.waiting(activeHub, held, required) != null &&
        (alerts[activeHub].orEmpty().isNotEmpty() || awaiting[activeHub].orEmpty().isNotEmpty())
    ) {
        Notice(
            tag = "waiting-for-admin",
            background = MaterialTheme.colorScheme.tertiaryContainer,
            foreground = MaterialTheme.colorScheme.onTertiaryContainer,
            title = stringResource(R.string.group_keys_waiting_title),
            body = stringResource(R.string.group_keys_waiting_body),
        )
    }
    when (val notice = hubId?.let { GroupKeysNotice.of(it, alerts, held, awaiting, required) }) {
        is GroupKeysNotice.GrantRefused -> Notice(
            tag = "grant-refused",
            background = MaterialTheme.colorScheme.errorContainer,
            foreground = MaterialTheme.colorScheme.onErrorContainer,
            title = stringResource(R.string.group_keys_alert_grant_refused_title, notice.count.toString()),
            body = stringResource(R.string.group_keys_alert_grant_refused_body, notice.codes.joinToString(", ")),
        )
        GroupKeysNotice.WaitingForAdmin -> Notice(
            tag = "waiting-for-admin",
            background = MaterialTheme.colorScheme.tertiaryContainer,
            foreground = MaterialTheme.colorScheme.onTertiaryContainer,
            title = stringResource(R.string.group_keys_waiting_title),
            body = stringResource(R.string.group_keys_waiting_body),
        )
        is GroupKeysNotice.GrantsPending -> Notice(
            tag = "grants-pending",
            background = MaterialTheme.colorScheme.tertiaryContainer,
            foreground = MaterialTheme.colorScheme.onTertiaryContainer,
            title = stringResource(R.string.group_keys_admin_grants_pending, notice.groups.toString()),
            body = null,
        )
        is GroupKeysNotice.ErasureRevoked, is GroupKeysNotice.AdminWork, GroupKeysNotice.AdminMemberless, null -> Unit
    }
    if (activeHub != null) GroupKeysNotice.adminWork(activeHub, work)?.let { notice ->
        val lines = listOfNotNull(
            notice.waitingMembers.takeIf { it > 0 }?.let { stringResource(R.string.group_keys_admin_unreachable, it.toString()) },
            notice.escrowRotated.takeIf { it > 0 }?.let { stringResource(R.string.group_keys_admin_escrow_rotated, it.toString()) },
            notice.refused.takeIf { it > 0 }?.let {
                stringResource(R.string.group_keys_admin_refused, it.toString(), notice.refusedCodes.joinToString(", "))
            },
            notice.rotationPending.takeIf { it > 0 }?.let { stringResource(R.string.group_keys_admin_rotation_pending, it.toString()) },
            notice.rewrapPending.takeIf { it > 0 }?.let { stringResource(R.string.group_keys_admin_rewrap_pending, it.toString()) },
        )
        Notice(
            tag = "admin-work",
            background = MaterialTheme.colorScheme.tertiaryContainer,
            foreground = MaterialTheme.colorScheme.onTertiaryContainer,
            title = lines.first(),
            body = lines.drop(1).joinToString("\n").ifEmpty { null },
        )
    }
}

@Composable
private fun Notice(tag: String, background: Color, foreground: Color, title: String, body: String?, onDismiss: (() -> Unit)? = null) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(background)
            .padding(horizontal = 16.dp, vertical = 8.dp)
            .testTag("group-keys-alert-$tag"),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(text = title, color = foreground, style = MaterialTheme.typography.titleSmall)
        if (body != null) Text(text = body, color = foreground, style = MaterialTheme.typography.bodySmall)
        if (onDismiss != null) {
            TextButton(onClick = onDismiss, modifier = Modifier.testTag("group-keys-alert-$tag-dismiss")) {
                Text(text = stringResource(R.string.common_dismiss), color = foreground)
            }
        }
    }
}

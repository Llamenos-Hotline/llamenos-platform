package org.llamenos.hotline.hub

import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.onEach
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.put
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.crypto.CryptoService
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Format-2 group keys on Android (#2961; wire spec §2.7–§2.9). This is the same model
 * as desktop's `src/client/lib/group-keys.ts` and iOS's `GroupKeysService`.
 *
 * The keyring lives in Rust ([CryptoService.v2Call]). Epoch and thread-key secrets
 * never enter the JVM. This service keeps the keyring in step with the hub chain:
 *
 * - Every verification of a hub's chain ([HubChainService.load], the one entry point)
 *   loads that chain into the keyring and adopts the grants addressed to this device.
 *   That happens in EVERY member hub, not only the one on screen (multi-hub axiom). A new
 *   epoch is adopted on the chain event, never at the next unlock (#2831).
 * - Each grant passes all four checks in the crate. A refused one is a visible alert
 *   ([keyAlerts], shown by `GroupKeysBanner`), never a silent skip (#2961 A2).
 * - [CryptoService.lock] zeroizes the Rust keyring, and the state kept here goes with it.
 */
@Singleton
class GroupKeysService @Inject constructor(
    private val apiService: ApiService,
    private val cryptoService: CryptoService,
) {
    /** A grant the crate refused, by its closed code (#2961 A2). */
    @Serializable
    data class KeyAlert(val hub: String, val group: String, val epoch: Int, val code: String, val detail: String)

    /** One `(group, epoch)` this device holds. */
    @Serializable
    data class HeldEpoch(val group: String, val epoch: Int)

    @Serializable
    private data class Adopted(val alerts: List<KeyAlert>)

    @Serializable
    private data class Held(val held: List<HeldEpoch>)

    private val json = Json { ignoreUnknownKeys = true }
    private val _alerts = MutableStateFlow<Map<String, List<KeyAlert>>>(emptyMap())
    private val _held = MutableStateFlow<Map<String, List<HeldEpoch>>>(emptyMap())

    /** The refused grants of each hub's last adoption. */
    val keyAlerts: StateFlow<Map<String, List<KeyAlert>>> = _alerts.asStateFlow()

    /**
     * The epochs this device holds, per hub the keyring has loaded. A loaded hub with
     * none means "waiting for an admin to finish setup" (#2961 Model 5, #1105). A hub
     * that is absent has not been loaded on this device yet.
     */
    val heldEpochs: StateFlow<Map<String, List<HeldEpoch>>> = _held.asStateFlow()

    init {
        // Locking zeroizes the keyring in Rust, so what this service remembers of it
        // goes too. Without that, a re-unlocked device would show the old hubs as loaded
        // before they are.
        cryptoService.unlockedState
            .filter { !it }
            .onEach { reset() }
            .launchIn(CoroutineScope(SupervisorJob() + Dispatchers.Default))
    }

    /** Forget every hub's alerts and held epochs. Called on lock, wipe and logout. */
    fun reset() {
        _alerts.value = emptyMap()
        _held.value = emptyMap()
    }

    /**
     * Load a just-verified chain into the keyring and adopt this device's grants.
     * [chain] is exactly the input the crate verified (`links`, `userChains`,
     * `anchor`). Called by [HubChainService] inside the hub's serialised section.
     */
    suspend fun sync(hubId: String, chain: JsonObject) {
        if (!cryptoService.isUnlocked) return
        cryptoService.v2Call(buildJsonObject { put("op", "loadHub"); put("chain", chain) }.toString())
        val response = apiService.request<JsonObject>("GET", apiService.hubPath(hubId, "/api/keys/grants"))
        val grants = response["grants"]?.jsonArray ?: JsonArray(emptyList())
        val adopted = json.decodeFromString<Adopted>(
            cryptoService.v2Call(buildJsonObject { put("op", "adoptGrants"); put("hub", hubId); put("grants", grants) }.toString()),
        )
        if (adopted.alerts.isNotEmpty()) {
            Log.w(TAG, "hub $hubId: ${adopted.alerts.size} grant(s) refused: ${adopted.alerts.map { it.code }}")
        }
        val held = json.decodeFromString<Held>(
            cryptoService.v2Call(buildJsonObject { put("op", "heldEpochs"); put("hub", hubId) }.toString()),
        )
        _alerts.value = _alerts.value + (hubId to adopted.alerts)
        _held.value = _held.value + (hubId to held.held)
    }

    private companion object {
        const val TAG = "GroupKeysService"
    }
}

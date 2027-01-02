package org.llamenos.hotline.helpers

import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import org.llamenos.core.mobileCreateAuthTokenFromSigningKey
import org.llamenos.core.mobileHubChain
import org.llamenos.core.mobileImportedIdentityInit
import org.llamenos.core.SigchainLink
import org.llamenos.protocol.HubTier

/**
 * HTTP client for the test simulation endpoints defined in
 * `apps/worker/routes/dev.ts`.
 *
 * All endpoints require `X-Test-Secret` header and `ENVIRONMENT=development`.
 * The hub URL and test secret are read from instrumentation arguments
 * (`testHubUrl`, `testSecret`), matching the pattern in [BaseSteps].
 *
 * Uses [java.net.HttpURLConnection] to stay consistent with the existing
 * test infrastructure (see ScenarioHooks).
 */
object SimulationClient {

    private const val TAG = "SimulationClient"
    private const val CONNECT_TIMEOUT_MS = 30_000
    private const val READ_TIMEOUT_MS = 30_000

    private val json = Json { ignoreUnknownKeys = true }

    /** Hub base URL — mirrors [BaseSteps.TEST_HUB_URL]. */
    val hubUrl: String by lazy {
        val args = InstrumentationRegistry.getArguments()
        args.getString("testHubUrl", "http://10.0.2.2:3000")
    }

    /**
     * Test secret for `X-Test-Secret` header.
     * Passed via instrumentation argument `testSecret`, e.g.:
     *   adb shell am instrument -e testSecret "test-reset-secret" ...
     *
     * Defaults to "test-reset-secret" for local Docker Compose development.
     */
    val testSecret: String by lazy {
        val args = InstrumentationRegistry.getArguments()
        args.getString("testSecret", "test-reset-secret")
    }

    // ─── Response Types ─────────────────────────────────────────────

    @Serializable
    data class CallSimulationResponse(
        val ok: Boolean = false,
        val callId: String = "",
        val status: String = "",
        val error: String? = null,
        val detail: String? = null,
    )

    @Serializable
    data class MessageSimulationResponse(
        val ok: Boolean = false,
        val conversationId: String = "",
        val messageId: String = "",
        val error: String? = null,
        val detail: String? = null,
    )

    @Serializable
    data class StatusResponse(
        val ok: Boolean = false,
        val error: String? = null,
        val detail: String? = null,
    )

    // ─── Call Simulation ────────────────────────────────────────────

    /**
     * Simulate an incoming call from [callerNumber].
     *
     * Corresponds to `POST /api/test-simulate/incoming-call`.
     * Returns a [CallSimulationResponse] with the generated `callId`.
     */
    fun simulateIncomingCall(
        callerNumber: String,
        language: String? = null,
        hubId: String? = null,
    ): CallSimulationResponse {
        val bodyMap = buildMap {
            put("callerNumber", callerNumber)
            if (language != null) put("language", language)
            if (hubId != null) put("hubId", hubId)
        }
        val responseText = post("/api/test-simulate/incoming-call", toJson(bodyMap))
        return json.decodeFromString<CallSimulationResponse>(responseText)
    }

    /**
     * Simulate a volunteer answering a call.
     *
     * Corresponds to `POST /api/test-simulate/answer-call`.
     */
    fun simulateAnswerCall(callId: String, pubkey: String): CallSimulationResponse {
        val bodyMap = mapOf("callId" to callId, "pubkey" to pubkey)
        val responseText = post("/api/test-simulate/answer-call", toJson(bodyMap))
        return json.decodeFromString<CallSimulationResponse>(responseText)
    }

    /**
     * Simulate ending a call.
     *
     * Corresponds to `POST /api/test-simulate/end-call`.
     */
    fun simulateEndCall(callId: String): CallSimulationResponse {
        val bodyMap = mapOf("callId" to callId)
        val responseText = post("/api/test-simulate/end-call", toJson(bodyMap))
        return json.decodeFromString<CallSimulationResponse>(responseText)
    }

    /**
     * Simulate a call going to voicemail (unanswered).
     *
     * Corresponds to `POST /api/test-simulate/voicemail`.
     */
    fun simulateVoicemail(callId: String): CallSimulationResponse {
        val bodyMap = mapOf("callId" to callId)
        val responseText = post("/api/test-simulate/voicemail", toJson(bodyMap))
        return json.decodeFromString<CallSimulationResponse>(responseText)
    }

    // ─── Message Simulation ─────────────────────────────────────────

    @Serializable
    private data class HubValueSealResponse(val sealed: HubTier)

    /** Seal [value] to [hubId]'s members group through the dev fixture's real crate keyring. */
    fun sealHubValue(hubId: String, typeRef: String, docId: String, value: JsonObject): HubTier {
        val responseText = post(
            "/api/test-simulate/hub-value",
            buildJsonObject {
                put("hubId", hubId)
                put("adminSeed", ADMIN_SEED_HEX)
                put("op", "seal")
                put("typeRef", typeRef)
                put("docId", docId)
                put("value", value)
            }.toString(),
        )
        return json.decodeFromString<HubValueSealResponse>(responseText).sealed
    }

    /**
     * Give [hubId] the reader groups a conversation thread is sealed to (#2961, wire §2.7),
     * as the hub admin's app creates them on first open: `admins` and each of [channels]'
     * responders, their epochs granted to every member device. A simulation has no admin
     * app open, so the test admin plays it (`POST /api/test-simulate/thread-readers`, the
     * route `tests/simulation-helpers.ts` `ensureThreadReaders` uses). Idempotent. Without
     * them the server refuses an inbound message: nobody could open it (`unknown_group`).
     */
    fun ensureThreadReaders(hubId: String, channels: List<String>) {
        val channelList = channels.joinToString(",") { "\"${escapeJson(it)}\"" }
        post(
            "/api/test-simulate/thread-readers",
            """{"hubId":"${escapeJson(hubId)}","adminSeed":"$ADMIN_SEED_HEX","channels":[$channelList]}""",
        )
    }

    /**
     * Simulate an incoming text message.
     *
     * Corresponds to `POST /api/test-simulate/incoming-message`.
     * [channel] defaults to "sms" on the server if omitted. The server refuses a message that
     * names no hub (#2395), so pass the scenario's [hubId].
     */
    fun simulateIncomingMessage(
        senderNumber: String,
        body: String,
        channel: String? = null,
        hubId: String? = null,
    ): MessageSimulationResponse {
        val bodyMap = buildMap {
            put("senderNumber", senderNumber)
            put("body", body)
            if (channel != null) put("channel", channel)
            if (hubId != null) put("hubId", hubId)
        }
        val responseText = post("/api/test-simulate/incoming-message", toJson(bodyMap))
        return json.decodeFromString<MessageSimulationResponse>(responseText)
    }

    /**
     * Simulate a delivery status update for an outbound message.
     *
     * Corresponds to `POST /api/test-simulate/delivery-status`.
     * [status] must be one of "delivered", "read", or "failed".
     */
    fun simulateDeliveryStatus(
        conversationId: String,
        messageId: String,
        status: String,
    ): StatusResponse {
        val bodyMap = mapOf(
            "conversationId" to conversationId,
            "messageId" to messageId,
            "status" to status,
        )
        val responseText = post("/api/test-simulate/delivery-status", toJson(bodyMap))
        return json.decodeFromString<StatusResponse>(responseText)
    }

    // ─── Identity Promotion ────────────────────────────────────────

    /**
     * Promote a pubkey to admin role on the backend.
     * The pubkey must belong to a registered volunteer (or will be created).
     *
     * Corresponds to `POST /api/test-promote-admin`.
     */
    fun promoteToAdmin(pubkey: String): StatusResponse {
        val body = """{"pubkey":"${escapeJson(pubkey)}"}"""
        val responseText = post("/api/test-promote-admin", body)
        return json.decodeFromString<StatusResponse>(responseText)
    }

    // ─── Shift Management ──────────────────────────────────────────

    /**
     * Create a shift covering the current time with the given volunteer.
     * Active call simulation requires on-shift volunteers for call routing.
     *
     * Corresponds to `POST /api/test-create-shift`.
     */
    fun createShift(pubkey: String, hubId: String? = null): StatusResponse {
        val fields = mutableListOf("\"pubkey\":\"${escapeJson(pubkey)}\"")
        if (hubId != null) fields.add("\"hubId\":\"${escapeJson(hubId)}\"")
        val body = "{${fields.joinToString(",")}}"
        val responseText = post("/api/test-create-shift", body)
        return json.decodeFromString<StatusResponse>(responseText)
    }

    // ─── Volunteers ─────────────────────────────────────────────

    /**
     * Create a user named [name] and make them a volunteer of [hubId], as the test admin
     * (`POST /api/users`, then a signed `role_grant` on the hub's chain). Returns their pubkey.
     */
    fun createVolunteer(name: String, hubId: String): String {
        val pubkey = Ed25519PrivateKeyParameters(java.security.SecureRandom()).generatePublicKey().encoded.toHex()
        authorizedRequest("POST", "/api/users", buildJsonObject { put("pubkey", pubkey); put("name", name) }.toString())
        addHubMember(pubkey, hubId, listOf("role-volunteer"))
        return pubkey
    }

    /**
     * Make the existing device identity [pubkey] a user named [name] and a member of [hubId]
     * holding exactly [roleIds], as the test admin (`POST /api/users`, then a signed
     * `role_grant` per bundle on the hub's chain) — [createVolunteer] for a key the app holds.
     */
    fun addUserToHub(pubkey: String, name: String, hubId: String, roleIds: List<String>) {
        authorizedRequest("POST", "/api/users", buildJsonObject { put("pubkey", pubkey); put("name", name) }.toString())
        addHubMember(pubkey, hubId, roleIds)
    }

    // ─── Hub roles and tags ──────────────────────────────────────

    /**
     * Create a custom role in [hubId] granting exactly [permissions], as an admin's device does
     * (#2961): its `{ name, description }` sealed to the hub's `members` group, stored through
     * `POST /api/hubs/:hubId/settings/roles`. Returns its id. A scenario picks the bundle by what it
     * grants; nothing here names a seeded role.
     */
    fun createHubRole(hubId: String, permissions: List<String>): String {
        val id = "role-${UUID.randomUUID()}"
        val sealed = sealHubValue(
            hubId,
            "hub-role",
            id,
            buildJsonObject {
                put("name", "Custom ${id.substring(5, 13)}")
                put("description", "")
            },
        )
        authorizedRequest(
            "POST",
            "/api/hubs/$hubId/settings/roles",
            buildJsonObject {
                put("id", id)
                put("permissions", JsonArray(permissions.map { JsonPrimitive(it) }))
                put("sealed", json.encodeToJsonElement(HubTier.serializer(), sealed))
            }.toString(),
        )
        return id
    }

    /** The permissions [hubId] lists for its role [roleId], as the server serves them. */
    fun hubRolePermissions(hubId: String, roleId: String): List<String> {
        val roles = json.parseToJsonElement(authorizedGet("/api/hubs/$hubId/settings/roles"))
            .jsonObject.getValue("roles").jsonArray.map { it.jsonObject }
        val role = checkNotNull(roles.firstOrNull { it["id"]?.jsonPrimitive?.content == roleId }) {
            "$hubId lists no role $roleId; listed: ${roles.map { it["id"] }}"
        }
        return role.getValue("permissions").jsonArray.map { it.jsonPrimitive.content }
    }

    /** The slugs of [hubId]'s tags, as the hub admin reads them through `GET /api/hubs/:hubId/tags`. */
    fun hubTagNames(hubId: String): List<String> =
        json.parseToJsonElement(authorizedGet("/api/hubs/$hubId/tags"))
            .jsonObject.getValue("tags").jsonArray.map { it.jsonObject.getValue("name").jsonPrimitive.content }

    /** The pubkeys in [hubId]'s fallback ring group, as the server holds them. */
    fun getFallbackGroup(hubId: String): List<String> =
        json.parseToJsonElement(authorizedGet("/api/hubs/$hubId/shifts/fallback"))
            .jsonObject.getValue("userPubkeys").jsonArray.map { it.jsonPrimitive.content }

    // ─── Custom Fields ───────────────────────────────────────────

    /**
     * The name of the text custom field labelled [label], defining it through
     * `PUT /api/settings/custom-fields` if the server has none. The definitions are one list for
     * the deployment, so the ones already there are sent back with it.
     */
    fun ensureTextCustomField(label: String): String {
        val path = "/api/settings/custom-fields"
        val fields = json.parseToJsonElement(authorizedGet(path)).jsonObject.getValue("fields").jsonArray
        fields.map { it.jsonObject }
            .firstOrNull { it.getValue("label").jsonPrimitive.content == label }
            ?.let { return it.getValue("name").jsonPrimitive.content }
        val name = label.lowercase().replace(' ', '_')
        val added = buildJsonObject {
            put("name", name)
            put("label", label)
            put("type", "text")
            put("context", "all")
            put("required", false)
            put("visibleToUsers", true)
            put("editableByUsers", true)
            put("order", fields.size)
        }
        authorizedRequest("PUT", path, buildJsonObject { put("fields", JsonArray(fields + added)) }.toString())
        return name
    }

    // ─── Hub Membership ──────────────────────────────────────────

    /**
     * Make [pubkey] a member of [hubId] holding [roleIds], as a hub admin's device
     * does it: a signed `role_grant` per bundle on the hub's authority chain,
     * signed by the test admin — the hub's founder (#3133). There is no unsigned
     * membership write; the server validates each link through the crate and
     * writes `hub_roles` from the chain.
     *
     * Bundles the chain has not defined yet get their `policy {kind: bundle}`
     * link first. Throws on any refusal.
     *
     * [roleIds] has no default: the old default (`role-admin`) names a role that does not
     * exist (the hub admin is `role-hub-admin`), and a member with it cannot list any hub.
     */
    fun addHubMember(pubkey: String, hubId: String, roleIds: List<String>) {
        val view = readChain(hubId)
        val held = view.held[pubkey].orEmpty()
        val intents = definePolicies(hubId, view, roleIds) +
            roleIds.distinct().filter { it !in held }.sorted().map { bundle ->
                buildJsonObject { put("type", "roleGrant"); put("user", pubkey); put("bundle", bundle) }
            }
        appendAsAdmin(hubId, view.head, intents)
    }

    /**
     * The fields an invite body carries beyond its name, phone and roles (#3133,
     * #3142), as the inviting admin's device produces them: `anchor` (the chain head
     * after defining whichever of [bundleIds] the chain lacks), the `code` it chose,
     * and `inviterSignature`, its signature over `{hub, inviteCodeHash, bundles,
     * anchor, inviter}`. The crate builds the message; this harness only signs it.
     */
    fun signedInviteFields(hubId: String, bundleIds: List<String>): JsonObject {
        var view = readChain(hubId)
        val policies = definePolicies(hubId, view, bundleIds)
        if (policies.isNotEmpty()) {
            appendAsAdmin(hubId, view.head, policies)
            view = readChain(hubId)
        }
        val code = java.util.UUID.randomUUID().toString()
        val userHead = adminUserHead()
        val message = crate("inviteMessage", buildJsonObject {
            put("intent", buildJsonObject {
                put("hub", hubId)
                put("code", code)
                put("bundles", JsonArray(bundleIds.distinct().sorted().map { JsonPrimitive(it) }))
                put("anchor", view.head)
                put("inviter", adminPubkeyHex)
                put("inviterUserHead", userHead)
            })
            put("inviterDevice", adminPubkeyHex)
        }).getValue("message").jsonPrimitive.content.hexToBytes()
        val signer = Ed25519Signer().apply { init(true, adminSigningKey); update(message, 0, message.size) }
        return buildJsonObject {
            put("anchor", buildJsonObject {
                put("hub", hubId)
                put("seq", view.head.getValue("seq"))
                put("hash", view.head.getValue("hash"))
            })
            put("code", code)
            put("inviterSignature", buildJsonObject {
                put("inviterDevice", adminPubkeyHex)
                put("inviterUserHead", userHead)
                put("sig", signer.generateSignature().toHex())
            })
        }
    }

    /**
     * Sign a pending member in, as an admin's approval does (`AdminJobRunner.approve`,
     * src/client/lib/admin-jobs.ts): redeeming an invite makes [pubkey] a PENDING
     * member of [hubId], holding nothing until an admin device signs a
     * `role_grant` for each bundle the invite chose (#3133). Throws if they are
     * not pending — a redemption that recorded nothing must not pass.
     */
    fun admitPendingMember(hubId: String, pubkey: String) {
        val members = json.parseToJsonElement(authorizedGet("/api/hubs/$hubId/pending-members"))
            .jsonObject.getValue("members").jsonArray.map { it.jsonObject }
        val pending = checkNotNull(members.firstOrNull { it["pubkey"]?.jsonPrimitive?.content == pubkey }) {
            "${pubkey.take(16)}… is not a pending member of $hubId; pending: ${members.map { it["pubkey"] }}"
        }
        addHubMember(pubkey, hubId, pending.getValue("bundles").jsonArray.map { it.jsonPrimitive.content })
    }

    // ─── Hub Management ───────────────────────────────────────────

    /**
     * `POST /api/hubs` wraps the hub: `{"hub":{"id":...}}`. The dev route it
     * replaced answered with a bare `{"id":...}`, which is why this exists.
     */
    @Serializable
    data class HubEnvelope(
        val hub: HubResponse,
    )

    @Serializable
    data class HubResponse(
        val id: String = "",
        val name: String = "",
        val error: String? = null,
    )

    /**
     * Admin Ed25519 signing seed — the same identity `tests/api-helpers.ts` and
     * iOS `TestAdminAPI` use, and the one `ci.yml` sets as `TEST_ADMIN_PUBKEY`.
     * It holds `role-super-admin`, whose permissions are `['*']`.
     */
    private const val ADMIN_SEED_HEX =
        "f54a5851e9372b87810a8e60cdd2e7cfd80b6e31c7af18188f7db106ceda8be7" // gitleaks:allow

    /**
     * The test admin's device id in its user chain — the one `tests/identity-helpers.ts`
     * `testDevice(ADMIN_SEED)` names, so every harness that initialises it agrees.
     */
    private val adminDeviceId: String by lazy { "test-device-${adminPubkeyHex.take(12)}" }

    /**
     * Authorization header for an authenticated request, signed with the admin
     * seed.
     *
     * Uses the Rust crypto already shipped in this APK rather than a new
     * dependency: `mobileCreateAuthTokenFromSigningKey` is uniffi-exported for
     * exactly this ("integration tests that need to sign requests on behalf of
     * a server-side identity ... where the signing secret is provided
     * out-of-band"). JCA's Ed25519 needs API 33 and `minSdk` here is 26, so the
     * platform alternative is not available.
     */
    private fun adminAuthHeader(method: String, path: String): String {
        val token = mobileCreateAuthTokenFromSigningKey(
            ADMIN_SEED_HEX,
            System.currentTimeMillis().toULong(),
            method,
            path,
        )
        val payload = AuthTokenPayload(
            pubkey = token.pubkey,
            timestamp = token.timestamp.toLong(),
            token = token.token,
            nonce = token.nonce,
        )
        return "Bearer ${json.encodeToString(payload)}"
    }

    /**
     * Wire shape of the `Authorization: Bearer <json>` payload the server's
     * `verifyAuthToken` parses. `nonce` is absent unless the signing key
     * supplies one, so it must be omitted rather than sent as null.
     */
    @Serializable
    private data class AuthTokenPayload(
        val pubkey: String,
        val timestamp: Long,
        val token: String,
        val nonce: String? = null,
    )

    /**
     * Authenticated `GET`, signed with the admin identity above.
     *
     * The simulation routes write; nothing here could read a stored row back.
     * This reads what the API actually serves — reading it from the database or
     * re-deriving it locally would prove nothing about the wire.
     */
    fun authorizedGet(path: String): String {
        return authorizedRequest("GET", path)
    }

    /**
     * Authenticated `PATCH`, signed with the admin identity above.
     *
     * Used to restore a deployment-wide setting to its pre-scenario value after a
     * save-and-verify assertion: a scenario that leaves its probe value behind
     * would poison the next scenario's starting state.
     */
    fun authorizedPatch(path: String, jsonBody: String): String {
        return authorizedRequest("PATCH", path, jsonBody)
    }

    private fun authorizedRequest(method: String, path: String, jsonBody: String? = null): String {
        val (code, text) = authorizedExchange(method, path, jsonBody)
        if (code !in 200..299) {
            throw IOException("$method $path -> HTTP $code: $text")
        }
        return text
    }

    /** [authorizedRequest] answering the status and body instead of throwing on a non-2xx. */
    private fun authorizedExchange(method: String, path: String, jsonBody: String? = null): Pair<Int, String> {
        val url = URL("$hubUrl$path")
        val conn = url.openConnection() as HttpURLConnection
        return try {
            conn.requestMethod = method
            conn.connectTimeout = CONNECT_TIMEOUT_MS
            conn.readTimeout = READ_TIMEOUT_MS
            // The server verifies the token over the URL's pathname, never its query.
            conn.setRequestProperty("Authorization", adminAuthHeader(method, path.substringBefore('?')))
            conn.setRequestProperty("X-Test-Secret", testSecret)
            if (jsonBody != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                conn.outputStream.use { it.write(jsonBody.toByteArray(Charsets.UTF_8)) }
            }
            val code = conn.responseCode
            val text = (if (code in 200..299) conn.inputStream else conn.errorStream)
                ?.bufferedReader()?.use { it.readText() } ?: ""
            code to text
        } finally {
            conn.disconnect()
        }
    }

    // ─── Settings read-back (behaviour assertions, #1743) ──────────
    //
    // All three routes answer a fully-populated object (stored values over
    // built-in defaults), so the fields are non-nullable: a missing field is
    // a decode failure, which is the loud failure we want.

    @Serializable
    data class CallSettingsResponse(
        val queueTimeoutSeconds: Int,
        val voicemailMaxSeconds: Int,
    )

    @Serializable
    data class SpamSettingsResponse(
        val voiceCaptchaEnabled: Boolean,
        val rateLimitEnabled: Boolean,
        val maxCallsPerMinute: Int,
        val blockDurationMinutes: Int,
    )

    @Serializable
    data class TranscriptionSettingsResponse(
        val globalEnabled: Boolean,
        val allowUserOptOut: Boolean,
    )

    /**
     * The call settings in force for [hubId] (its own values over the deployment's),
     * or with no hub the deployment's values.
     */
    fun getCallSettings(hubId: String? = null): CallSettingsResponse =
        json.decodeFromString(authorizedGet("${settingsRoute(hubId)}/call"))

    /** [getCallSettings], for the spam settings. */
    fun getSpamSettings(hubId: String? = null): SpamSettingsResponse =
        json.decodeFromString(authorizedGet("${settingsRoute(hubId)}/spam"))

    private fun settingsRoute(hubId: String?): String =
        if (hubId == null) "/api/settings" else "/api/hubs/$hubId/settings"

    fun getTranscriptionSettings(): TranscriptionSettingsResponse =
        json.decodeFromString(authorizedGet("/api/settings/transcription"))

    /**
     * Poll a server-side read until [matches] holds, or fail naming what
     * never happened and the last value the server actually reported.
     *
     * This is the behaviour-assertion counterpart of Compose's `waitUntil`:
     * the save PATCH is fired from a coroutine after the tap returns, so the
     * read-back has to poll. The deadline only bounds a genuinely absent
     * state change — a slow emulator cannot trip it, because the condition
     * becomes true the moment the server stores the value.
     */
    fun <T> awaitServerState(
        what: String,
        timeoutMs: Long = 15_000,
        intervalMs: Long = 250,
        fetch: () -> T,
        matches: (T) -> Boolean,
    ): T {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (true) {
            val last = fetch()
            if (matches(last)) return last
            if (System.currentTimeMillis() >= deadline) {
                throw AssertionError(
                    "$what — server never reflected it within ${timeoutMs}ms; last value: $last",
                )
            }
            Thread.sleep(intervalMs)
        }
    }

    /**
     * Found an isolated test hub through the route an operator uses, as the
     * test admin's device founds one (#2963, #3133): a client-minted id and the
     * founder's signed new-hub genesis, then a `policy {kind: bundle}` link for
     * every bundle the hub can grant — so a scenario's invites and grants name
     * defined bundles, and the app's own invite anchor needs no new link.
     *
     * Links are built and hashed by the crate (`mobileHubChain` `build` /
     * `signingMessage` / `assemble`, the ops for a signer whose key lives outside
     * a crate session) and signed with the admin seed here. The crate refuses a
     * genesis whose signer has no user chain, so the test admin is given one
     * first, here, through the real API ([ensureAdminUserChain]).
     *
     * `POST /api/hubs` makes its founder a member; that founder is this admin
     * identity, not the app's own device identity — so a scenario that needs the
     * app to *see* the hub still adds the device identity (see
     * HubSwitchSteps.launchWithTwoHubs).
     *
     * Hub is NOT deleted after the scenario — stale hubs accumulate and are
     * purged periodically.
     */
    fun createTestHub(name: String? = null): HubResponse {
        ensureAdminDeviceRegistered()
        val hubName = name ?: "android-test-${System.currentTimeMillis()}"
        val founding = json.parseToJsonElement(authorizedGet("/api/hubs/founding")).jsonObject
        val founderBundles = founding.getValue("bundles").jsonArray.map { it.jsonObject.getValue("bundle").jsonPrimitive.content }
        val id = UUID.randomUUID().toString()
        val (genesis, head) = signAsAdmin(
            hub = id,
            prev = null,
            intent = buildJsonObject {
                put("type", "genesis")
                put("bundles", buildJsonArray { founderBundles.sorted().forEach { add(JsonPrimitive(it)) } })
            },
        )
        val body = buildJsonObject {
            put("id", id)
            put("name", hubName)
            put("genesis", genesis)
        }.toString()
        val path = "/api/hubs"
        val responseText = authorizedRequest("POST", path, body)
        // POST /api/hubs answers 201 with `{"hub":{"id":...}}`.
        val hub = json.decodeFromString<HubEnvelope>(responseText).hub
        // Commit every grantable bundle: the founder's first (it ends the
        // genesis bootstrap), then the rest the hub can grant.
        val grantable = bundlesOf(id)
        val ordered = founderBundles.sorted() + grantable.keys.filter { it !in founderBundles }.sorted()
        appendAsAdmin(id, head, ordered.map { bundle -> bundlePolicyIntent(bundle, grantable) })
        return hub
    }

    // ─── Hub chain, signed as the test admin (#3133) ─────────────

    /** The test admin's Ed25519 signing key — the device every harness link is signed by. */
    private val adminSigningKey by lazy { Ed25519PrivateKeyParameters(ADMIN_SEED_HEX.hexToBytes(), 0) }

    /** The test admin's user pubkey; its single device key is the same key. */
    private val adminPubkeyHex: String by lazy { adminSigningKey.generatePublicKey().encoded.toHex() }

    /** The crate's stateless hub-chain ops (`hub_chain::call_json`). */
    private fun crate(op: String, request: JsonObject): JsonObject =
        json.parseToJsonElement(mobileHubChain(JsonObject(request + ("op" to JsonPrimitive(op))).toString())).jsonObject

    /** The test admin's user-chain head — the head every link it signs names. */
    private fun adminUserHead(): JsonObject {
        val links = ensureAdminUserChain()
        val last = links.last().jsonObject
        return buildJsonObject { put("seq", last.getValue("seqNo")); put("hash", last.getValue("hash")) }
    }

    private fun adminUserChain(): JsonArray =
        json.parseToJsonElement(authorizedGet("/api/users/$adminPubkeyHex/sigchain")).jsonObject.getValue("links").jsonArray

    /**
     * The test admin's user chain, initialised first if it has none (#3133): a
     * hub genesis names its founder's user-chain head, and the crate refuses one
     * whose signing device is not active in that chain.
     *
     * The suite establishes this itself rather than relying on a step outside
     * it, so a local run and a CI run start from the same state. It goes through
     * the real API, as a first device does (DeviceRegistrationManager): the
     * crate builds and signs the genesis, the PUK generation-1 envelope and the
     * `puk_epoch` (`mobileImportedIdentityInit` — the admin's key lives outside
     * the app's crate session), and the server validates every link.
     *
     * Idempotent: an admin that already has a chain is left alone — a second
     * genesis would be a different first device (fresh X-Wing key, fresh PUK),
     * and the server refuses it as a sequence mismatch. A genesis another
     * instrumentation process appended first (shards sharing one backend)
     * answers 409 here; the chain it made is then the one used.
     */
    @Synchronized
    private fun ensureAdminUserChain(): JsonArray {
        val existing = adminUserChain()
        if (existing.isNotEmpty()) return existing
        val init = mobileImportedIdentityInit(ADMIN_SEED_HEX, adminDeviceId, java.time.Instant.now().toString())
        val sigchainPath = "/api/users/$adminPubkeyHex/sigchain"
        val (code, text) = authorizedExchange("POST", sigchainPath, appendBody(init.genesis, "genesis").toString())
        if (code == HttpURLConnection.HTTP_CONFLICT) {
            val raced = adminUserChain()
            check(raced.isNotEmpty()) { "POST $sigchainPath -> HTTP 409 with no chain to read: $text" }
            Log.i(TAG, "test admin's user chain was initialised concurrently; using it")
            return raced
        }
        if (code !in 200..299) throw IOException("POST $sigchainPath -> HTTP $code: $text")
        // The envelope is stored BEFORE the chain claims the PUK (PROTOCOL.md §2.11).
        authorizedRequest(
            "POST",
            "/api/puk/envelopes",
            buildJsonObject {
                put("envelopes", buildJsonArray {
                    add(buildJsonObject {
                        put("deviceId", adminDeviceId)
                        put("generation", init.pukGeneration.toInt())
                        // The seed it seals, by the key the puk_epoch below claims (#4083).
                        put(
                            "dhPubkey",
                            json.parseToJsonElement(init.pukEpoch.payloadJson).jsonObject.getValue("dhPubkey").jsonPrimitive.content,
                        )
                        put("envelope", buildJsonObject {
                            put("enc", init.pukEnvelope.enc)
                            put("ct", init.pukEnvelope.ct)
                        })
                    })
                })
            }.toString(),
        )
        authorizedRequest("POST", sigchainPath, appendBody(init.pukEpoch, "puk_epoch").toString())
        Log.i(TAG, "initialised the test admin's user chain on $hubUrl")
        return adminUserChain()
    }

    /** The `POST /users/:pubkey/sigchain` body for a crate-built [link]; its payload is sent as the object it hashed. */
    private fun appendBody(link: SigchainLink, linkType: String): JsonObject = buildJsonObject {
        put("seqNo", link.seq.toLong())
        put("linkType", linkType)
        put("payload", json.parseToJsonElement(link.payloadJson))
        put("signature", link.signature)
        link.prevHash?.let { put("prevHash", it) }
        put("hash", link.entryHash)
        put("signerDeviceId", link.signerDeviceId)
        put("signerPubkey", link.signerPubkey)
        put("timestamp", link.timestamp)
    }

    /**
     * One link from [intent] on [prev] (null for a genesis), signed as the test
     * admin: the crate builds the unsigned link and its signing message, the
     * seed signs it, the crate assembles it. Answers the link and the head it makes.
     */
    private fun signAsAdmin(hub: String, prev: JsonObject?, intent: JsonObject, userHead: JsonObject = adminUserHead()): Pair<JsonObject, JsonObject> {
        val unsigned = crate("build", buildJsonObject {
            put("hub", hub)
            put("prev", prev ?: JsonNull)
            put("signerUser", adminPubkeyHex)
            put("signerUserHead", userHead)
            put("intent", intent)
        })
        val signing = crate("signingMessage", buildJsonObject {
            put("unsigned", unsigned)
            put("signerDevice", adminPubkeyHex)
        })
        val message = signing.getValue("message").jsonPrimitive.content.hexToBytes()
        val signer = Ed25519Signer().apply { init(true, adminSigningKey); update(message, 0, message.size) }
        val link = crate("assemble", buildJsonObject {
            put("unsigned", unsigned)
            put("signerDevice", adminPubkeyHex)
            put("sig", signer.generateSignature().toHex())
        })
        val head = buildJsonObject { put("seq", unsigned.getValue("seq")); put("hash", signing.getValue("entryHash")) }
        return link to head
    }

    /** Sign [intents] in order on [head] and append each; the server's answer is the next head. */
    private fun appendAsAdmin(hubId: String, head: JsonObject, intents: List<JsonObject>) {
        val userHead = adminUserHead()
        var prev = head
        for (intent in intents) {
            val (link, _) = signAsAdmin(hubId, prev, intent, userHead)
            val answer = authorizedRequest("POST", "/api/hubs/$hubId/chain", buildJsonObject { put("link", link) }.toString())
            prev = json.parseToJsonElement(answer).jsonObject.getValue("head").jsonObject
        }
    }

    /** The bundles [hubId] can grant, with their concrete permissions (`GET /hubs/:id/bundles`). */
    private fun bundlesOf(hubId: String): Map<String, List<String>> =
        json.parseToJsonElement(authorizedGet("/api/hubs/$hubId/bundles")).jsonObject.getValue("bundles").jsonArray
            .associate { b ->
                val o = b.jsonObject
                o.getValue("bundle").jsonPrimitive.content to o.getValue("permissions").jsonArray.map { it.jsonPrimitive.content }
            }

    private fun bundlePolicyIntent(bundle: String, grantable: Map<String, List<String>>): JsonObject {
        val permissions = checkNotNull(grantable[bundle]) { "bundle $bundle is not grantable" }
        return buildJsonObject {
            put("type", "bundlePolicy")
            put("bundle", bundle)
            put("permissions", buildJsonArray { permissions.sorted().forEach { add(JsonPrimitive(it)) } })
        }
    }

    /** The policy intents defining whichever of [bundleIds] the chain lacks. */
    private fun definePolicies(hubId: String, view: ChainView, bundleIds: List<String>): List<JsonObject> {
        val missing = bundleIds.distinct().filter { it !in view.defined }.sorted()
        if (missing.isEmpty()) return emptyList()
        val grantable = bundlesOf(hubId)
        return missing.map { bundlePolicyIntent(it, grantable) }
    }

    /** The harness's fold of a hub chain: its head, the bundles it defines, and each user's bundles. */
    private class ChainView(val head: JsonObject, val defined: Set<String>, val held: Map<String, Set<String>>)

    /**
     * Read [hubId]'s whole chain as the test admin and fold its role links. A
     * test-side view for deciding what to sign — the crate is the verifier, and
     * the server re-validates every link this harness appends.
     */
    private fun readChain(hubId: String): ChainView {
        val links = mutableListOf<JsonObject>()
        while (true) {
            val page = json.parseToJsonElement(authorizedGet("/api/hubs/$hubId/chain?from=${links.size + 1}")).jsonObject
            val got = page.getValue("links").jsonArray.map { it.jsonObject }
            links += got
            val hasMore = page["hasMore"]?.jsonPrimitive?.content == "true"
            if (!hasMore || got.isEmpty()) break
        }
        check(links.isNotEmpty()) { "hub $hubId has no authority chain" }
        val defined = mutableSetOf<String>()
        val held = mutableMapOf<String, MutableSet<String>>()
        for (l in links) {
            val b = l.getValue("body").jsonObject
            when (b["type"]?.jsonPrimitive?.content) {
                "genesis" -> for (m in (b.getValue("members") as JsonArray)) {
                    val mo = m.jsonObject
                    held[mo.getValue("user").jsonPrimitive.content] =
                        mo.getValue("bundles").jsonArray.map { it.jsonPrimitive.content }.toMutableSet()
                }
                "policy" -> if (b["kind"]?.jsonPrimitive?.content == "bundle") defined += b.getValue("bundle").jsonPrimitive.content
                ROLE_GRANT -> held.getOrPut(b.getValue("user").jsonPrimitive.content) { mutableSetOf() } += b.getValue("bundle").jsonPrimitive.content
                ROLE_REVOKE -> held[b.getValue("user").jsonPrimitive.content]?.remove(b.getValue("bundle").jsonPrimitive.content)
            }
        }
        val last = links.last()
        return ChainView(
            head = buildJsonObject { put("seq", last.getValue("seq")); put("hash", last.getValue(ENTRY_HASH)) },
            defined = defined,
            held = held,
        )
    }

    private const val ROLE_GRANT = "role_grant"
    private const val ROLE_REVOKE = "role_revoke"
    private const val ENTRY_HASH = "entryHash"

    private fun String.hexToBytes(): ByteArray = chunked(2).map { it.toInt(16).toByte() }.toByteArray()

    private fun ByteArray.toHex(): String = joinToString("") { "%02x".format(it) }

    /**
     * The X25519 key the test admin is addressed by (CI's `TEST_ADMIN_DECRYPTION_PUBKEY`),
     * derived from [ADMIN_SEED_HEX] by `tests/crypto-helpers.ts` `adminHpkeRecipient()`. It is
     * not the Ed25519 signing pubkey and is never derived from it (#1283).
     */
    private const val ADMIN_X25519_HEX =
        "27f9c3be4b64aa793509386bc20da41a1ce70df8f360d574f20035a17726a177"

    @Volatile
    private var adminDeviceRegistered = false

    /**
     * Make the test admin a hub admin that can READ: a registered device key.
     *
     * Everything a user writes in a hub is sealed to `readersFor(hub, 'admin')` — the
     * registered device X25519 keys of the hub's admins — and the app refuses to write
     * when that set is empty (`NoAdminReaderException`, #1035). `POST /api/hubs` makes this
     * admin each scenario hub's founder, but a founder with no registered device reads
     * nothing, so a hub of only that is the hub the refusal exists to reject: "Adding a
     * comment to the timeline" failed on it. The desktop registers its device on unlock and
     * the setup wizard before it founds the hub (#1034); this is the same
     * `POST /api/devices/register`, idempotent per `pushToken`. Nothing relaxes the server
     * or the app: the fixture supplies the admin a real hub always has.
     *
     * Called by [createTestHub], so no scenario hub exists without a reader. Throws on a
     * non-2xx — a hub with no reader is not a state to carry on from.
     */
    @Synchronized
    private fun ensureAdminDeviceRegistered() {
        if (adminDeviceRegistered) return
        val edPubkey = mobileCreateAuthTokenFromSigningKey(
            ADMIN_SEED_HEX, System.currentTimeMillis().toULong(), "GET", "/",
        ).pubkey
        authorizedRequest(
            "POST",
            "/api/devices/register",
            """{"platform":"android","pushToken":"test-device-cucumber-admin","wakeKeyPublic":"$ADMIN_X25519_HEX","ed25519Pubkey":"$edPubkey","x25519Pubkey":"$ADMIN_X25519_HEX","deviceName":"cucumber admin"}""",
        )
        adminDeviceRegistered = true
    }

    // ─── Invite verification (#764) ───────────────────────────────

    /**
     * Attempt `POST /api/invites/redeem` for [code] as the test admin identity
     * and return the HTTP status. Redemption by an already-registered identity
     * is a grant merge, not an error — so a live invite answers 200, while a
     * revoked (deleted) one is rejected with 400 before any user lookup. The
     * status distinguishes "the link still works" from "the link is dead".
     */
    fun attemptRedeemInvite(code: String): Int {
        val path = "/api/invites/redeem"
        val token = mobileCreateAuthTokenFromSigningKey(
            ADMIN_SEED_HEX,
            System.currentTimeMillis().toULong(),
            "POST",
            path,
        )
        val body = buildString {
            append("""{"code":"${escapeJson(code)}","pubkey":"${token.pubkey}",""")
            append(""""timestamp":${token.timestamp},"token":"${escapeJson(token.token)}"""")
            token.nonce?.let { append(""","nonce":"${escapeJson(it)}"""") }
            append("}")
        }
        val conn = URL("$hubUrl$path").openConnection() as HttpURLConnection
        return try {
            conn.requestMethod = "POST"
            conn.connectTimeout = CONNECT_TIMEOUT_MS
            conn.readTimeout = READ_TIMEOUT_MS
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val status = conn.responseCode
            (if (status in 200..299) conn.inputStream else conn.errorStream)
                ?.bufferedReader()?.use { it.readText() }
            status
        } finally {
            conn.disconnect()
        }
    }

    /**
     * The platform audit chain (`GET /api/admin/audit`), signed as the test
     * admin. Invite lifecycle events are audited on the platform chain — the
     * routes pass `hubId = null` and carry the hub inside `details` instead.
     * Throws on non-2xx.
     */
    fun getPlatformAuditLog(): String = authorizedGet("/api/admin/audit")

    // ─── HTTP Helpers ───────────────────────────────────────────────

    /**
     * Send a POST request to the test hub with JSON body and required headers.
     *
     * @throws SimulationException if the HTTP request fails or returns a non-2xx status.
     */
    private fun post(path: String, jsonBody: String, authorization: String? = null): String {
        val url = URL("$hubUrl$path")
        Log.d(TAG, "POST $url")

        val conn = url.openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.connectTimeout = CONNECT_TIMEOUT_MS
            conn.readTimeout = READ_TIMEOUT_MS
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            // Authenticated when a signed header is supplied; the remaining
            // callers are /api/test-simulate/* routes, which have no
            // authenticated equivalent and are development-only by design.
            if (authorization != null) {
                conn.setRequestProperty("Authorization", authorization)
            } else {
                conn.setRequestProperty("X-Test-Secret", testSecret)
            }

            conn.outputStream.use { os ->
                os.write(jsonBody.toByteArray(Charsets.UTF_8))
            }

            val code = conn.responseCode
            val body = if (code in 200..299) {
                conn.inputStream.bufferedReader().use { it.readText() }
            } else {
                val errorBody = try {
                    conn.errorStream?.bufferedReader()?.use { it.readText() } ?: ""
                } catch (_: IOException) { "" }
                Log.w(TAG, "POST $path returned HTTP $code: $errorBody")
                // Return the error body so the caller can parse the `error` field
                errorBody.ifBlank { """{"ok":false,"error":"HTTP $code"}""" }
            }

            Log.d(TAG, "Response ($code): ${body.take(500)}")
            return body
        } finally {
            conn.disconnect()
        }
    }

    /**
     * Build a JSON object string from a [Map].
     * Using manual construction to avoid pulling in a JSON serializer dependency
     * just for request bodies (response parsing uses kotlinx.serialization).
     */
    private fun toJson(map: Map<String, String>): String {
        val entries = map.entries.joinToString(",") { (k, v) ->
            "\"${escapeJson(k)}\":\"${escapeJson(v)}\""
        }
        return "{$entries}"
    }

    private fun escapeJson(s: String): String =
        s.replace("\\", "\\\\")
            .replace("\"", "\\\"")
            .replace("\n", "\\n")
            .replace("\r", "\\r")
            .replace("\t", "\\t")
}

/**
 * Exception thrown when a simulation endpoint request fails.
 */
class SimulationException(message: String, cause: Throwable? = null) : RuntimeException(message, cause)

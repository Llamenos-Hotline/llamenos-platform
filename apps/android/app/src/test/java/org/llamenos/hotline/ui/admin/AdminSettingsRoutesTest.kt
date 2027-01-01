package org.llamenos.hotline.ui.admin

import org.llamenos.hotline.api.SessionState
import org.llamenos.hotline.crypto.CryptoService
import androidx.lifecycle.SavedStateHandle
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.hotline.hub.HubMembership
import org.llamenos.hotline.model.TelephonyProviderType
import java.util.Collections
import org.llamenos.hotline.hub.InviteSigner
import org.llamenos.hotline.hub.SignedInviteFields
import org.llamenos.protocol.ChainHead
import org.llamenos.protocol.InviterSignature
import org.llamenos.protocol.InviteAnchor

/**
 * The five admin settings screens — telephony, call, IVR languages,
 * transcription and spam — against a real [ApiService] and a [MockWebServer]
 * that answers **only** the method/path pairs the worker mounts, and 404s
 * everything else exactly as the real server does.
 *
 * Every one of these screens used to send `PUT` to a path the server either
 * does not mount at all (`/api/settings/telephony`, `/api/admin/settings`) or
 * mounts only under `PATCH`, carrying a body naming fields no schema declares.
 * Measured against a live backend, signed as the test admin (#1724):
 *
 *     GET    /api/settings/telephony          -> 404 Not Found
 *     PUT    /api/settings/telephony          -> 404 Not Found
 *     GET    /api/admin/settings              -> 404 Not Found
 *     PUT    /api/admin/settings/transcription -> 404 Not Found
 *     PUT    /api/settings/call               -> 404 Not Found
 *     PUT    /api/settings/ivr-languages      -> 404 Not Found
 *     PUT    /api/settings/spam               -> 404 Not Found
 *
 * so no admin setting entered on Android has ever been stored, and the screens
 * reported nothing wrong.
 *
 * The route table below is a **mirror** of the server's, not a source of truth,
 * and the mock is a server rather than an echo: a dispatcher that answered
 * whatever the client asked would confirm any bug the client has — which is
 * exactly how a first version of `AdminViewModelShiftsTest` came to pin
 * `PUT .../shifts/:id` as if it were the contract.
 * `apps/worker/__tests__/unit/mobile-client-routes.test.ts` is what holds this
 * mirror to the worker's real route table (#1728).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class AdminSettingsRoutesTest {

    private lateinit var server: MockWebServer
    private val requests: MutableList<RecordedRequest> = Collections.synchronizedList(mutableListOf())
    private val bodies: MutableMap<String, String> = Collections.synchronizedMap(mutableMapOf())

    /** What the fake server currently holds, so a write is observable by a read. */
    private var storedCall = """{"queueTimeoutSeconds":90,"voicemailMaxSeconds":120}"""
    private var storedCallB = """{"queueTimeoutSeconds":150,"voicemailMaxSeconds":180}"""
    private var defaultCall = """{"queueTimeoutSeconds":60,"voicemailMaxSeconds":60}"""
    private val hubFlow = MutableStateFlow<String?>("hub-a")
    private var storedTranscription = """{"globalEnabled":false,"allowUserOptOut":false}"""
    private var storedSpam =
        """{"voiceCaptchaEnabled":false,"rateLimitEnabled":true,"maxCallsPerMinute":3,"blockDurationMinutes":30,"overLimitAction":"reject"}"""
    private var storedIvr = """{"enabledLanguages":["es","en","zh"]}"""
    private var storedProvider = "null"
    private var storedErasure: () -> String = { erasureQueue("request-a") }

    /**
     * Every method/path pair the worker mounts for these five screens, from
     * `apps/worker/routes/settings.ts` and `provider-setup.ts`. Note that
     * telephony reads from `/settings/telephony-provider` but writes through
     * `POST /provider-setup/configure`: `PATCH /settings/telephony-provider` is
     * mounted but answers 400 "updateTelephonyProvider is deprecated", so it is
     * not an alternative, and it is deliberately absent here.
     */
    private fun routeFor(request: RecordedRequest): (() -> String)? {
        val path = request.path.orEmpty().substringBefore('?')
        val body = request.body.readUtf8()
        if (body.isNotEmpty()) bodies["${request.method} $path"] = body
        return when ("${request.method} $path") {
            // The other hub and the deployment default: a save in hub-a must leave both alone.
            "GET /api/hubs/hub-b/settings/call" -> ({ storedCallB })
            "PATCH /api/hubs/hub-b/settings/call" -> ({ merge(storedCallB, body).also { storedCallB = it } })
            "GET /api/settings/call" -> ({ defaultCall })
            "PATCH /api/settings/call" -> ({ merge(defaultCall, body).also { defaultCall = it } })
            "GET /api/hubs/hub-a/settings/call" -> ({ storedCall })
            "PATCH /api/hubs/hub-a/settings/call" -> ({ merge(::storedCall.get(), body).also { storedCall = it } })
            "GET /api/settings/transcription" -> ({ storedTranscription })
            "PATCH /api/settings/transcription" ->
                ({ merge(storedTranscription, body).also { storedTranscription = it } })
            "GET /api/hubs/hub-a/settings/spam" -> ({ storedSpam })
            "PATCH /api/hubs/hub-a/settings/spam" -> ({ merge(storedSpam, body).also { storedSpam = it } })
            "GET /api/hubs/hub-a/settings/ivr-languages" -> ({ storedIvr })
            "PATCH /api/hubs/hub-a/settings/ivr-languages" -> ({ body.also { storedIvr = it } })
            "GET /api/hubs/hub-a/erasure/requests" -> storedErasure
            "GET /api/hubs/hub-a/settings/telephony-provider" -> ({ storedProvider })
            "POST /api/hubs/hub-a/provider-setup/configure" -> ({ configure(body) })
            else -> null
        }
    }

    /** A `PATCH` on an all-optional settings schema merges, as the service does. */
    private fun merge(stored: String, patch: String): String {
        val current = Json.parseToJsonElement(stored).jsonObject.toMutableMap()
        if (patch.isNotEmpty()) current += Json.parseToJsonElement(patch).jsonObject
        return Json.encodeToString(
            kotlinx.serialization.json.JsonObject.serializer(),
            kotlinx.serialization.json.JsonObject(current),
        )
    }

    /** `POST /provider-setup/configure` answers `{ok:true}` and stores the config. */
    private fun configure(body: String): String {
        val sent = Json.parseToJsonElement(body).jsonObject
        val provider = sent["provider"]?.jsonPrimitive?.content ?: "twilio"
        val phone = sent["phoneNumber"]?.jsonPrimitive?.content
        val credentials = sent["credentials"]?.jsonObject.orEmpty()
        storedProvider = buildString {
            append("""{"type":"$provider"""")
            if (phone != null) append(""","phoneNumber":"$phone"""")
            // The whole set is replaced: what the request leaves out is gone (`ProviderSetup.configure`).
            credentials.forEach { (name, value) -> append(""","$name":$value""") }
            append("}")
        }
        return """{"ok":true}"""
    }

    private fun Map<String, kotlinx.serialization.json.JsonElement>?.orEmpty() =
        this ?: emptyMap()

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += request
                val handler = routeFor(request)
                    ?: return MockResponse().setResponseCode(404).setBody("""{"error":"Not Found"}""")
                return MockResponse().setBody(handler())
            }
        }
        server.start()
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        server.shutdown()
    }

    private fun browsedHub(): ActiveHubState = mockk<ActiveHubState>(relaxed = true).also {
        every { it.activeHubId } returns hubFlow
        every { it.membership } returns MutableStateFlow(HubMembership.Loaded)
    }

    private fun apiService(
        activeHubState: ActiveHubState = browsedHub(),
        io: CoroutineDispatcher = UnconfinedTestDispatcher(),
    ): ApiService {
        val store = InMemoryKeyValueStore()
        store.store(KeystoreService.KEY_HUB_URL, server.url("/").toString().trimEnd('/'))
        return ApiService(
            authInterceptor = mockk(relaxed = true),
            retryInterceptor = mockk(relaxed = true),
            keystoreService = store,
            activeHubState = activeHubState,
        ).also {
            it.client = OkHttpClient()
            it.ioDispatcher = io
        }
    }

    private fun newViewModel(io: CoroutineDispatcher = UnconfinedTestDispatcher()): AdminViewModel {
        val activeHubState = browsedHub()
        return AdminViewModel(apiService(activeHubState, io), SavedStateHandle(), CryptoService(), TEST_INVITE_ANCHORS, mockk<SessionState>(relaxed = true), mockk(), activeHubState)
    }

    private fun seen() = requests.map { "${it.method} ${it.path?.substringBefore('?')}" }

    private fun sentBody(key: String) = bodies.getValue(key)

    // ── Call settings ────────────────────────────────────────────────

    @Test
    fun `call settings load the two values the server has, over PATCH not PUT`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            vm.loadCallSettings()
            advanceUntilIdle()

            assertEquals(90, vm.uiState.value.queueTimeoutSeconds)
            assertEquals(120, vm.uiState.value.voicemailMaxSeconds)
            assertNull(vm.uiState.value.callSettingsError)

            vm.updateQueueTimeout(240)
            vm.saveCallSettings()
            advanceUntilIdle()

            assertTrue(
                "expected PATCH /api/hubs/hub-a/settings/call, saw ${seen()}",
                seen().contains("PATCH /api/hubs/hub-a/settings/call"),
            )
            assertTrue(
                "PUT /api/hubs/hub-a/settings/call is not mounted — the server answers 404",
                seen().none { it == "PUT /api/hubs/hub-a/settings/call" },
            )
            val body = Json.parseToJsonElement(sentBody("PATCH /api/hubs/hub-a/settings/call")).jsonObject
            assertEquals("240", body.getValue("queueTimeoutSeconds").jsonPrimitive.content)
            // The three settings this screen used to offer do not exist.
            for (invented in listOf("ringTimeout", "maxCallDuration", "parallelRingCount")) {
                assertTrue("$invented is not a field callSettingsSchema declares", invented !in body)
            }
            // Read back: the server now holds it, and the screen shows what it stored.
            assertEquals(240, vm.uiState.value.queueTimeoutSeconds)
            assertNull(vm.uiState.value.callSettingsError)
        }

    @Test
    fun `a saved call setting is what a fresh load reads back`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            vm.loadCallSettings()
            advanceUntilIdle()
            vm.updateVoicemailMax(300)
            vm.saveCallSettings()
            advanceUntilIdle()

            val second = newViewModel()
            second.loadCallSettings()
            advanceUntilIdle()

            assertEquals(
                "the save must reach the server, not just the first screen's state",
                300, second.uiState.value.voicemailMaxSeconds,
            )
        }

    // ── Two hubs ─────────────────────────────────────────────────────

    @Test
    fun `a save in one hub leaves the other hub and the default unchanged`() =
        runTest(UnconfinedTestDispatcher()) {
            val otherHub = storedCallB
            val default = defaultCall
            val vm = newViewModel()
            vm.loadCallSettings()
            advanceUntilIdle()

            vm.updateQueueTimeout(240)
            vm.saveCallSettings()
            advanceUntilIdle()

            assertEquals(240, Json.parseToJsonElement(storedCall).jsonObject.getValue("queueTimeoutSeconds").jsonPrimitive.content.toInt())
            assertEquals(otherHub, storedCallB)
            assertEquals(default, defaultCall)
        }

    @Test
    fun `a form read in one hub is not saved into the next one`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            vm.loadCallSettings()
            advanceUntilIdle()

            hubFlow.value = "hub-b"
            advanceUntilIdle()
            vm.saveCallSettings()
            advanceUntilIdle()

            assertTrue("nothing may be written: ${seen()}", seen().none { it.startsWith("PATCH") })
            assertEquals(DEFAULT_QUEUE_TIMEOUT_SECONDS, vm.uiState.value.queueTimeoutSeconds)
            assertNotNull(vm.uiState.value.callSettingsError)
        }

    // ── Transcription ────────────────────────────────────────────────

    @Test
    fun `transcription reads and writes the route the server mounts`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            vm.toggleTranscription(true)
            advanceUntilIdle()

            assertTrue(
                "expected PATCH /api/settings/transcription, saw ${seen()}",
                seen().contains("PATCH /api/settings/transcription"),
            )
            assertTrue(
                "/api/admin/settings has no route at all — only /admin/security-events, /admin/devices and /admin/events exist",
                seen().none { it.contains("/api/admin/settings") },
            )
            val body = Json.parseToJsonElement(
                sentBody("PATCH /api/settings/transcription"),
            ).jsonObject
            assertEquals("true", body.getValue("globalEnabled").jsonPrimitive.content)
            assertTrue("`enabled` is not a field the schema declares", "enabled" !in body)
            assertTrue(
                "`allowVolunteerOptOut` is not a field the schema declares",
                "allowVolunteerOptOut" !in body,
            )
            assertTrue(vm.uiState.value.transcriptionEnabled)
            assertNull(vm.uiState.value.settingsError)

            val second = newViewModel()
            second.loadCallSettings() // any load; the point is the second read below
            advanceUntilIdle()
            assertEquals(
                """{"globalEnabled":true,"allowUserOptOut":false}""",
                storedTranscription,
            )
        }

    // ── Spam ─────────────────────────────────────────────────────────

    @Test
    fun `spam settings carry the per-minute limit and the block duration, and no bypass`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            vm.loadSpamSettings()
            advanceUntilIdle()

            assertEquals(3, vm.uiState.value.maxCallsPerMinute)
            assertEquals(30, vm.uiState.value.blockDurationMinutes)
            assertTrue(vm.uiState.value.rateLimitEnabled)

            vm.updateMaxCallsPerMinute(7)
            vm.updateBlockDuration(45)
            vm.saveSpamSettings()
            advanceUntilIdle()

            assertTrue(
                "expected PATCH /api/hubs/hub-a/settings/spam, saw ${seen()}",
                seen().contains("PATCH /api/hubs/hub-a/settings/spam"),
            )
            assertTrue(seen().none { it == "PUT /api/hubs/hub-a/settings/spam" })
            val body = Json.parseToJsonElement(sentBody("PATCH /api/hubs/hub-a/settings/spam")).jsonObject
            assertEquals("7", body.getValue("maxCallsPerMinute").jsonPrimitive.content)
            assertEquals("45", body.getValue("blockDurationMinutes").jsonPrimitive.content)
            assertTrue(
                "the rate limit is per minute; maxCallsPerHour is not a field the schema declares",
                "maxCallsPerHour" !in body,
            )
            assertTrue(
                "the server has no known-number bypass at all",
                "knownNumberBypass" !in body,
            )
            // Not on this screen, so not in the request: the hub keeps the action it chose (#1643).
            assertTrue("overLimitAction must not be sent: $body", "overLimitAction" !in body)
            assertEquals(
                "reject",
                Json.parseToJsonElement(storedSpam).jsonObject.getValue("overLimitAction").jsonPrimitive.content,
            )
            assertEquals(7, vm.uiState.value.maxCallsPerMinute)
            assertNull(vm.uiState.value.spamSettingsError)
        }

    // ── IVR languages ────────────────────────────────────────────────

    @Test
    fun `IVR languages are the ordered array the server stores, not a code-to-bool map`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            vm.loadIvrLanguages()
            advanceUntilIdle()

            assertEquals(listOf("es", "en", "zh"), vm.uiState.value.ivrEnabledLanguages)

            // Enabling appends, so the digits callers already know do not move.
            vm.toggleIvrLanguage("de", true)
            vm.saveIvrLanguages()
            advanceUntilIdle()

            assertTrue(
                "expected PATCH /api/hubs/hub-a/settings/ivr-languages, saw ${seen()}",
                seen().contains("PATCH /api/hubs/hub-a/settings/ivr-languages"),
            )
            assertTrue(seen().none { it == "PUT /api/hubs/hub-a/settings/ivr-languages" })
            val body = Json.parseToJsonElement(
                sentBody("PATCH /api/hubs/hub-a/settings/ivr-languages"),
            ).jsonObject
            assertTrue(
                "the server rejects a {languages: {code: bool}} map with 400 at enabledLanguages",
                "languages" !in body,
            )
            assertEquals(
                listOf("es", "en", "zh", "de"),
                body.getValue("enabledLanguages").jsonArray.map { it.jsonPrimitive.content },
            )
            assertEquals(listOf("es", "en", "zh", "de"), vm.uiState.value.ivrEnabledLanguages)
            assertNull(vm.uiState.value.ivrLanguagesError)
        }

    @Test
    fun `disabling an IVR language removes only that one and keeps the rest in order`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            vm.loadIvrLanguages()
            advanceUntilIdle()

            vm.toggleIvrLanguage("en", false)
            vm.saveIvrLanguages()
            advanceUntilIdle()

            assertEquals(listOf("es", "zh"), vm.uiState.value.ivrEnabledLanguages)
            assertEquals("""{"enabledLanguages":["es","zh"]}""", storedIvr)
        }

    // ── Telephony ────────────────────────────────────────────────────

    @Test
    fun `telephony reads the provider route and writes through provider-setup`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            vm.loadTelephonySettings()
            advanceUntilIdle()

            // Unconfigured: the route answers a bare `null`, which is the empty
            // form and not an error.
            assertNull(vm.uiState.value.telephonyError)
            assertEquals("", vm.uiState.value.telephonyAccountSid)

            vm.updateTelephonyAccountSid("AC" + "a".repeat(32))
            vm.updateTelephonyAuthToken("token-1")
            vm.updateTelephonyPhoneNumber("+15550001111")
            vm.saveTelephonySettings()
            advanceUntilIdle()

            assertTrue(
                "expected GET /api/hubs/hub-a/settings/telephony-provider, saw ${seen()}",
                seen().contains("GET /api/hubs/hub-a/settings/telephony-provider"),
            )
            assertTrue(
                "expected POST /api/hubs/hub-a/provider-setup/configure, saw ${seen()}",
                seen().contains("POST /api/hubs/hub-a/provider-setup/configure"),
            )
            assertTrue(
                "/api/settings/telephony has never existed — 404 on every verb",
                seen().none { it.endsWith("/api/settings/telephony") },
            )
            assertTrue(
                "PATCH /api/hubs/hub-a/settings/telephony-provider answers 400 'deprecated' and must not be used",
                seen().none { it == "PATCH /api/hubs/hub-a/settings/telephony-provider" },
            )

            val body = Json.parseToJsonElement(
                sentBody("POST /api/hubs/hub-a/provider-setup/configure"),
            ).jsonObject
            assertEquals("twilio", body.getValue("provider").jsonPrimitive.content)
            assertEquals("+15550001111", body.getValue("phoneNumber").jsonPrimitive.content)
            assertEquals(
                mapOf("accountSid" to "AC" + "a".repeat(32), "authToken" to "token-1"),
                body.getValue("credentials").jsonObject.mapValues { it.value.jsonPrimitive.content },
            )

            // The write is read back, so the screen shows what the server stored.
            assertEquals(TelephonyProviderType.Twilio, vm.uiState.value.telephonyProvider)
            assertEquals("+15550001111", vm.uiState.value.telephonyPhoneNumber)
            assertNull(vm.uiState.value.telephonyError)
        }

    /** A save replaces the whole credential set, and this form holds only two of its fields. */
    @Test
    fun `a provider this form cannot fill is never saved over`() =
        runTest(UnconfinedTestDispatcher()) {
            val stored =
                """{"type":"signalwire","accountSid":"project-1","authToken":"token-1","signalwireSpace":"example","phoneNumber":"+15550001111"}"""
            storedProvider = stored
            val vm = newViewModel()
            vm.loadTelephonySettings()
            advanceUntilIdle()

            vm.updateTelephonyPhoneNumber("+15550002222")
            assertFalse(vm.uiState.value.canSaveTelephony)
            vm.saveTelephonySettings()
            // Nor may a provider be switched to with fields this form has no place for.
            vm.updateTelephonyProvider(TelephonyProviderType.Vonage)
            vm.saveTelephonySettings()
            advanceUntilIdle()

            assertTrue("nothing may be written: ${seen()}", seen().none { it.startsWith("POST") })
            assertEquals(stored, storedProvider)
        }

    @Test
    fun `a Twilio save with a credential missing is never sent`() =
        runTest(UnconfinedTestDispatcher()) {
            storedProvider = """{"type":"twilio","accountSid":"AC1","authToken":"token-1","phoneNumber":"+15550001111"}"""
            val vm = newViewModel()
            vm.loadTelephonySettings()
            advanceUntilIdle()
            assertTrue(vm.uiState.value.canSaveTelephony)

            vm.updateTelephonyAuthToken("")
            vm.saveTelephonySettings()
            advanceUntilIdle()

            assertTrue("nothing may be written: ${seen()}", seen().none { it.startsWith("POST") })
        }

    // ── Erasure queue ────────────────────────────────────────────────

    private fun erasureQueue(id: String) =
        """{"requests":[{"id":"$id","userId":"user-of-$id","status":"pending","requestedAt":"2026-12-01T00:00:00.000Z",""" +
            """"executeAt":"2026-12-04T00:00:00.000Z","requestedBy":"${"aa".repeat(32)}","emergencyOverride":false}],"total":1}"""

    @Test
    fun `an erasure queue answered after a hub change is not shown under the next hub`() =
        runTest(UnconfinedTestDispatcher()) {
            // Requests suspend, as they do on a device, so the hub can change while one is out.
            val vm = newViewModel(io = StandardTestDispatcher(testScheduler))
            storedErasure = {
                hubFlow.value = "hub-b"
                erasureQueue("request-a")
            }

            vm.loadErasureRequests()
            advanceUntilIdle()

            assertTrue(seen().contains("GET /api/hubs/hub-a/erasure/requests"))
            assertEquals("hub-b", hubFlow.value)
            assertEquals(emptyList<ErasureRequestEntry>(), vm.uiState.value.erasureRequests)
            assertFalse(vm.uiState.value.isLoadingErasure)
        }

    @Test
    fun `a hub change drops the erasure queue and the erasure being confirmed`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            vm.loadErasureRequests()
            advanceUntilIdle()
            assertEquals(listOf("request-a"), vm.uiState.value.erasureRequests.map { it.id })
            vm.showImmediateErasureDialog("user-of-request-a")
            vm.updateImmediateErasureJustification("asked in writing")

            hubFlow.value = "hub-b"
            vm.executeImmediateErasure()
            advanceUntilIdle()

            assertTrue(vm.uiState.value.erasureRequests.isEmpty())
            assertNull(vm.uiState.value.showImmediateErasureDialog)
            assertTrue("nobody is erased in hub-b: ${seen()}", seen().none { it.startsWith("POST") })
        }

    @Test
    fun `the provider picker offers every provider the server accepts`() {
        assertEquals(
            "the picker listed five of the eight providers, so Telnyx, Bandwidth and " +
                "FreeSWITCH operators could not select their own",
            TelephonyProviderType.entries.toSet(),
            TELEPHONY_PROVIDER_PICKER_ORDER.toSet(),
        )
    }

    // ── The mock is a server, not an echo ────────────────────────────

    @Test
    fun `the mock refuses the verbs and paths these screens used to send`() =
        runTest(UnconfinedTestDispatcher()) {
            val api = apiService()
            val refused = listOf(
                "PUT" to "/api/settings/call",
                "PUT" to "/api/settings/spam",
                "PUT" to "/api/settings/ivr-languages",
                "PUT" to "/api/settings/transcription",
                "GET" to "/api/settings/telephony",
                "PUT" to "/api/settings/telephony",
                "GET" to "/api/admin/settings",
                "PUT" to "/api/admin/settings/transcription",
            )
            for ((method, path) in refused) {
                val error = runCatching {
                    api.requestNoContent(method, path)
                }.exceptionOrNull()
                assertTrue(
                    "$method $path must 404, or this suite proves nothing about routes; got $error",
                    error is ApiException && error.code == 404,
                )
            }
        }
}

/** The invite anchor the view model asks for (#3133): the crate is not loaded on the JVM. */
private val TEST_INVITE_ANCHORS = InviteSigner { hubId, _ ->
    SignedInviteFields(
        anchor = InviteAnchor(hash = "c".repeat(64), hub = hubId, seq = 1),
        code = "00000000-0000-4000-8000-000000000001",
        signature = InviterSignature(inviterDevice = "d".repeat(64), inviterUserHead = ChainHead(hash = "e".repeat(64), seq = 1), sig = "f".repeat(128)),
    )
}

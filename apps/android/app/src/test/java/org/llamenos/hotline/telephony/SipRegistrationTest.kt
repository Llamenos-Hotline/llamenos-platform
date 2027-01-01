package org.llamenos.hotline.telephony

import org.llamenos.hotline.api.SessionState
import android.content.Context
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.mockkStatic
import io.mockk.slot
import io.mockk.unmockkStatic
import io.mockk.verify
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.linphone.core.Account
import org.linphone.core.AccountListener
import org.linphone.core.AccountParams
import org.linphone.core.Address
import org.linphone.core.AuthInfo
import org.linphone.core.Call
import org.linphone.core.CallLog
import org.linphone.core.CallParams
import org.linphone.core.Core
import org.linphone.core.CoreListener
import org.linphone.core.Factory
import org.linphone.core.MediaEncryption
import org.linphone.core.NatPolicy
import org.linphone.core.RegistrationState
import org.llamenos.hotline.R
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.api.ShiftClockRepository
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeyValueStore
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.hotline.hub.HubRepository
import org.llamenos.hotline.mockPushRegistrationManager
import org.llamenos.hotline.model.LlamenosEvent
import org.llamenos.hotline.service.AttributedHubEvent
import org.llamenos.hotline.telephony.EndedCallHold
import org.llamenos.hotline.ui.dashboard.DashboardViewModel
import org.llamenos.hotline.ui.shifts.ShiftsViewModel
import java.util.Collections

/**
 * #1188: clocking in must leave this device registered to ring for every member hub.
 *
 * The request side is real — a real [ApiService] builds every request, and the server's actual
 * response shapes are parsed by its real JSON decoding — and so are [SipRegistrar] and
 * [LinphoneService]. Only liblinphone itself is replaced: its native library does not load on
 * the JVM, so an actual SIP REGISTER cannot happen here. These tests therefore assert everything
 * up to the liblinphone boundary: one account per SIP identity added to the core, an [AuthInfo]
 * carrying the password, every member hub bound to a registration, and registration state
 * following liblinphone's callbacks.
 *
 * The backend is answered in-process by [backend], an OkHttp interceptor that never calls
 * `proceed()` — so no socket is ever opened. These tests are about clock and registration
 * STATE, not transport; a real loopback socket made them fail on any transient `IOException`
 * (one of the three clock POSTs failing leaves `clockedIn` wrong), and the view model swallows
 * that exception into its error state, so the only symptom was a misleading set assertion
 * (#1811's queue ejection). Every clock action is also checked for a swallowed failure — see
 * [assertNoClockError] — so a request that does fail names itself instead.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class SipRegistrationTest {

    private val requests = Collections.synchronizedList(mutableListOf<String>())
    @Volatile private var sipTokenResponse: FakeResponse = sipTokenOk()

    /** Runs as the server answers the hub list, before the app has the answer. */
    @Volatile private var onHubsRequest: () -> Unit = {}

    /** A backend answer: status code and JSON body. */
    private data class FakeResponse(val code: Int, val body: String)

    /**
     * The backend, answered without a socket: the interceptor returns the response itself
     * instead of calling `chain.proceed()`, so OkHttp never reaches its connect step.
     */
    private val backend = Interceptor { chain ->
        val request = chain.request()
        val path = request.url.encodedPath
        requests += "${request.method} $path"
        // The shapes apps/worker/routes/shifts.ts actually returns.
        val answer = when {
            path.endsWith("/shifts/clock-in") || path.endsWith("/shifts/clock-out") ->
                FakeResponse(200, """{"ok":true}""")
            path.endsWith("/shifts/my-status") ->
                FakeResponse(200, """{"onShift":false,"currentShift":null,"nextShift":null}""")
            path.endsWith("/shifts") -> FakeResponse(200, """{"shifts":[]}""")
            path == "/api/hubs" -> {
                onHubsRequest()
                FakeResponse(200, HUBS_JSON)
            }
            path == "/api/telephony/sip-token" -> sipTokenResponse
            else -> FakeResponse(404, """{"error":"Not Found"}""")
        }
        Response.Builder()
            .request(request)
            .protocol(Protocol.HTTP_1_1)
            .code(answer.code)
            .message(if (answer.code in 200..299) "OK" else "Error")
            .body(answer.body.toResponseBody("application/json".toMediaType()))
            .build()
    }

    private val factory = mockk<Factory>()
    private val core = mockk<Core>(relaxed = true)
    private val authInfos = mutableListOf<CreatedAuthInfo>()
    private val accounts = mutableListOf<Account>()
    private val accountParams = mutableListOf<AccountParams>()

    /** Params cloned from a live account — how liblinphone wants a registered account edited. */
    private val clonedAccountParams = mutableListOf<AccountParams>()
    private val accountListeners = mutableMapOf<Account, AccountListener>()
    private val coreListener = slot<CoreListener>()
    private val natPolicies = mutableListOf<NatPolicy>()
    private val appliedEncryptions = mutableListOf<MediaEncryption>()
    private val installedRootCas = mutableListOf<String>()

    private val activeHubId = MutableStateFlow<String?>(HUB_A)
    private val activeHubState = mockk<ActiveHubState>(relaxed = true).also {
        every { it.activeHubId } returns activeHubId
    }
    private val cryptoService = mockk<CryptoService>(relaxed = true)
    private val notifier = mockk<IncomingCallNotifier>(relaxed = true)

    /**
     * ONE virtual clock for the main dispatcher and the application scope. [SipRegistrar] arms
     * its credential-renewal timer on `Dispatchers.Main` from the application scope, so a test
     * can only advance that timer if both share a scheduler.
     */
    private val scheduler = TestCoroutineScheduler()
    private val appScope = TestScope(UnconfinedTestDispatcher(scheduler))

    private lateinit var apiService: ApiService
    private lateinit var linphoneService: LinphoneService
    private lateinit var sipRegistrar: SipRegistrar
    private lateinit var shiftClockRepository: ShiftClockRepository

    private data class CreatedAuthInfo(
        val username: String?,
        val userId: String?,
        val password: String?,
        val ha1: String?,
        val realm: String?,
        val domain: String?,
        val authInfo: AuthInfo,
    )

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher(scheduler))
        mockkStatic(Factory::class)
        every { Factory.instance() } returns factory
        every { factory.createCore(any(), any(), any()) } returns core
        every { core.audioPayloadTypes } returns emptyArray()
        every { core.addListener(capture(coreListener)) } returns Unit
        every { factory.createAddress(any()) } answers { mockk<Address>(relaxed = true) }
        every { factory.createAuthInfo(any(), any(), any(), any(), any(), any()) } answers {
            mockk<AuthInfo>(relaxed = true).also { authInfo ->
                authInfos += CreatedAuthInfo(
                    username = arg(0), userId = arg(1), password = arg(2),
                    ha1 = arg(3), realm = arg(4), domain = arg(5), authInfo = authInfo,
                )
            }
        }
        every { core.createAccountParams() } answers {
            mockk<AccountParams>(relaxed = true).also { params ->
                accountParams += params
                every { params.clone() } answers {
                    mockk<AccountParams>(relaxed = true).also { clonedAccountParams += it }
                }
            }
        }
        // liblinphone's own capability check: the real core answers for the device, and the
        // service refuses to register when an algorithm is unsupported. Say yes here and let
        // the dedicated test say no.
        every { core.isMediaEncryptionSupported(any()) } returns true
        every { core.setMediaEncryption(any()) } answers { appliedEncryptions += firstArg<MediaEncryption>(); 0 }
        every { core.isMediaEncryptionMandatory } returns true
        every { core.setRootCaData(any()) } answers { installedRootCas += firstArg<String>() }
        every { core.createNatPolicy() } answers {
            mockk<NatPolicy>(relaxed = true).also { natPolicies += it }
        }
        every { core.createAccount(any()) } answers {
            val createdWith = firstArg<AccountParams>()
            mockk<Account>(relaxed = true).also { account ->
                every { account.addListener(any()) } answers { accountListeners[account] = firstArg() }
                // The real Account hands back the params it was created with; editing a
                // registered account means cloning them, changing the clone and assigning it.
                every { account.params } returns createdWith
                accounts += account
            }
        }
        every { core.addAccount(any()) } returns 0

        val store = mockk<KeyValueStore>(relaxed = true)
        every { store.retrieve(KeystoreService.KEY_HUB_URL) } returns HUB_URL
        apiService = ApiService(
            authInterceptor = mockk(relaxed = true),
            retryInterceptor = mockk(relaxed = true),
            keystoreService = store,
            activeHubState = activeHubState,
        ).also {
            it.ioDispatcher = UnconfinedTestDispatcher()
            it.client = OkHttpClient.Builder().addInterceptor(backend).build()
        }
        linphoneService = LinphoneService(
            mockk<Context>(relaxed = true),
            activeHubState,
            cryptoService,
            IncomingCallTracker(),
            notifier,
            appScope,
        )
        linphoneService.initialize()
        sipRegistrar = SipRegistrar(apiService, linphoneService, appScope)
        shiftClockRepository = ShiftClockRepository(apiService)
    }

    @After
    fun tearDown() {
        unmockkStatic(Factory::class)
        Dispatchers.resetMain()
    }

    private fun shiftsViewModel() = ShiftsViewModel(apiService, activeHubState, shiftClockRepository, sipRegistrar)

    /** The SIP credential's AuthInfo; a TURN relay credential is an AuthInfo on the core too. */
    private fun sipAuthInfo() = authInfos.single { it.username == SIP_USERNAME }

    // ---- Registration on clock-in ----

    @Test
    fun `clockIn registers every member hub with SIP credentials attached`() {
        val vm = shiftsViewModel()
        assertEquals("no registration before clocking in", emptySet<String>(), linphoneService.registeredHubIds())

        vm.clockIn()

        // Every member hub — not only the active one — is bound to a registration.
        assertEquals(setOf(HUB_A, HUB_B), linphoneService.registeredHubIds())
        assertEquals(setOf(HUB_A, HUB_B), linphoneService.registrationStates.value.keys)

        // The password reaches liblinphone as an AuthInfo for the SIP domain.
        val created = sipAuthInfo()
        assertEquals(SIP_USERNAME, created.username)
        assertEquals(SIP_PASSWORD, created.password)
        assertEquals(SIP_DOMAIN, created.domain)
        verify { core.addAuthInfo(created.authInfo) }

        // Both hubs got the same identity from the server, so they share ONE account:
        // registering one AOR twice would ring this device twice per call.
        val account = accounts.single()
        verify(exactly = 1) { core.addAccount(account) }
        val params = accountParams.single()
        verify { params.isRegisterEnabled = true }
        verify { params.expires = LinphoneService.REGISTER_EXPIRES_SECONDS }
        verify { factory.createAddress("sip:$SIP_USERNAME@$SIP_DOMAIN") }
        verify { factory.createAddress("sip:$SIP_DOMAIN;transport=tls") }

        assertTrue(requests.contains("POST /api/hubs/$HUB_A/shifts/clock-in"))
        assertTrue(requests.contains("GET /api/hubs"))
        assertTrue(requests.contains("GET /api/telephony/sip-token"))
        assertNull(vm.uiState.value.callSetupErrorRes)
    }

    // ---- #1188: TLS trust, media encryption, ICE ----
    //
    // Each of the three asserts the defect it fixes: SRTP mandated against a DTLS endpoint,
    // a TLS chain with nothing to verify it against, and iceServers parsed then dropped.

    @Test
    fun `TLS chain and hostname are verified for every registration`() {
        shiftsViewModel().clockIn()

        // Registration is over TLS and these are the checks whose absence turned a self-signed
        // PBX certificate into `tlsv1 alert unknown ca`. They are never switched off: the fix is
        // to give the client something to verify AGAINST, below.
        verify { core.verifyServerCertificates(true) }
        verify { core.verifyServerCn(true) }
        verify(exactly = 0) { core.verifyServerCertificates(false) }
        verify(exactly = 0) { core.verifyServerCn(false) }
    }

    @Test
    fun `the server-published trust anchor becomes the core's root CA`() {
        shiftsViewModel().clockIn()

        // setRootCaData REPLACES the trust store, which is the point: for a self-hosted PBX the
        // correct anchor set is exactly this one certificate, so a public CA mis-issuing for the
        // PBX hostname buys an adversary nothing.
        assertEquals(listOf(TRUST_ANCHOR_PEM), installedRootCas)
        assertEquals(setOf(HUB_A, HUB_B), linphoneService.registeredHubIds())
    }

    @Test
    fun `the trust anchor is installed once for hubs sharing an identity`() {
        shiftsViewModel().clockIn()
        assertEquals(1, installedRootCas.size)
    }

    @Test
    fun `a token with no trust anchor registers against the device trust store, still verifying`() {
        sipTokenResponse = sipTokenOk(trustAnchor = null)

        shiftsViewModel().clockIn()

        // A deployment whose SIP edge holds a publicly-trusted certificate publishes no anchor;
        // the device's own roots are then correct and must not be replaced.
        assertTrue(installedRootCas.isEmpty())
        verify { core.verifyServerCertificates(true) }
        assertEquals(setOf(HUB_A, HUB_B), linphoneService.registeredHubIds())
    }

    @Test
    fun `an anchor carrying private key material is refused`() {
        sipTokenResponse = sipTokenOk(
            trustAnchor = "-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n" +
                "-----BEGIN PRIVATE KEY-----\ny\n-----END PRIVATE KEY-----\n",
        )
        val vm = shiftsViewModel()

        vm.clockIn()

        assertTrue(installedRootCas.isEmpty())
        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
        verify(exactly = 0) { core.addAccount(any()) }
        assertEquals(R.string.dashboard_error_in_app_calls_unavailable, vm.uiState.value.callSetupErrorRes)
    }

    @Test
    fun `an anchor that is not a certificate is refused`() {
        sipTokenResponse = sipTokenOk(trustAnchor = "not a pem at all")
        val vm = shiftsViewModel()

        vm.clockIn()

        assertTrue(installedRootCas.isEmpty())
        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
    }

    @Test
    fun `the media encryption the server issued is what gets applied, and stays mandatory`() {
        shiftsViewModel().clockIn()

        // The server provisions `media_encryption: dtls` on the PJSIP endpoint and says so in
        // the token. Hardcoding SRTP here — which is what shipped — could not negotiate with it.
        assertTrue("DTLS applied", appliedEncryptions.contains(MediaEncryption.DTLS))
        assertFalse("SRTP never applied for a dtls-srtp credential", appliedEncryptions.contains(MediaEncryption.SRTP))
        assertTrue(core.isMediaEncryptionMandatory)
    }

    @Test
    fun `an SRTP credential applies SRTP, not the default`() {
        sipTokenResponse = sipTokenOk(mediaEncryption = "srtp")

        shiftsViewModel().clockIn()

        assertEquals(MediaEncryption.SRTP, appliedEncryptions.last())
        assertTrue(core.isMediaEncryptionMandatory)
    }

    @Test
    fun `a credential asking for unencrypted media is refused`() {
        sipTokenResponse = sipTokenOk(mediaEncryption = "none")
        val vm = shiftsViewModel()

        vm.clockIn()

        // Not a fallback to plaintext and not a fallback to mandatory-off: no registration.
        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
        verify(exactly = 0) { core.addAccount(any()) }
        assertEquals(R.string.dashboard_error_in_app_calls_unavailable, vm.uiState.value.callSetupErrorRes)
    }

    @Test
    fun `an unrecognised media encryption is refused`() {
        sipTokenResponse = sipTokenOk(mediaEncryption = "sframe-someday")

        shiftsViewModel().clockIn()

        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
        verify(exactly = 0) { core.addAccount(any()) }
    }

    @Test
    fun `an algorithm liblinphone cannot do is refused rather than downgraded`() {
        every { core.isMediaEncryptionSupported(MediaEncryption.DTLS) } returns false

        shiftsViewModel().clockIn()

        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
        verify(exactly = 0) { core.addAccount(any()) }
    }

    @Test
    fun `issued ICE servers become the account's NAT policy with ICE, STUN and TURN enabled`() {
        shiftsViewModel().clockIn()

        // Before this, iceServers was deserialised and dropped: no policy at all, so liblinphone
        // offered host candidates only.
        val policy = natPolicies.single()
        verify { policy.isIceEnabled = true }
        verify { policy.isStunEnabled = true }
        verify { policy.isTurnEnabled = true }
        // The TURN host wins over the STUN host when they differ: the relay candidate is the one
        // a symmetric-NAT volunteer cannot do without.
        verify { policy.stunServer = TURN_HOST }
        verify { policy.stunServerUsername = TURN_USERNAME }
        verify { policy.isUdpTurnTransportEnabled = true }
        verify { policy.isTcpTurnTransportEnabled = true }
        verify { accountParams.single().natPolicy = policy }
    }

    @Test
    fun `the TURN credential reaches liblinphone as an AuthInfo keyed on the TURN username`() {
        shiftsViewModel().clockIn()

        val turnAuth = authInfos.single { it.username == TURN_USERNAME }
        assertEquals(TURN_USERNAME, turnAuth.userId)
        assertEquals(TURN_CREDENTIAL, turnAuth.password)
        verify { core.addAuthInfo(turnAuth.authInfo) }
    }

    @Test
    fun `clocking out drops the TURN credential with the SIP one`() {
        val vm = shiftsViewModel()
        vm.clockIn()
        val turnAuth = authInfos.single { it.username == TURN_USERNAME }

        vm.clockOut()

        verify { core.removeAuthInfo(turnAuth.authInfo) }
    }

    @Test
    fun `STUN-only ICE servers enable ICE and STUN but not TURN`() {
        sipTokenResponse = sipTokenOk(iceServers = STUN_ONLY_ICE_SERVERS)

        shiftsViewModel().clockIn()

        // The honest no-relay case: the server says so when TURN_HOST/TURN_SECRET are unset, and
        // a symmetric-NAT volunteer is then reachable by phone only.
        val policy = natPolicies.single()
        verify { policy.isIceEnabled = true }
        verify { policy.stunServer = "$SIP_DOMAIN:3478" }
        verify(exactly = 0) { policy.isTurnEnabled = true }
        assertTrue(authInfos.none { it.username == TURN_USERNAME })
    }

    @Test
    fun `no ICE servers means no NAT policy rather than an empty one`() {
        sipTokenResponse = sipTokenOk(iceServers = "[]")

        shiftsViewModel().clockIn()

        assertTrue(natPolicies.isEmpty())
        verify { accountParams.single().natPolicy = null }
        assertEquals(setOf(HUB_A, HUB_B), linphoneService.registeredHubIds())
    }

    @Test
    fun `rotated credentials rebuild the NAT policy so the relay keeps working`() {
        shiftsViewModel().clockIn()
        val first = natPolicies.single()

        // A renewed token: same SIP identity, a fresh TURN credential.
        linphoneService.registerHubAccount(
            HUB_A,
            sipParams(SIP_USERNAME, SIP_PASSWORD).copy(
                iceServers = listOf(
                    SipIceServer("stun:$TURN_HOST"),
                    SipIceServer("turn:$TURN_HOST?transport=udp", "9999999999:$SIP_USERNAME", "renewed"),
                ),
            ),
        )

        assertEquals(2, natPolicies.size)
        val second = natPolicies.last()
        assertTrue(first !== second)
        verify { second.stunServerUsername = "9999999999:$SIP_USERNAME" }
        verify { clonedAccountParams.single().natPolicy = second }
    }

    // ---- #1188: the runtime RECORD_AUDIO grant ----

    @Test
    fun `a refused microphone clocks in but leaves this device unregistered`() {
        val vm = shiftsViewModel()

        vm.clockIn(microphoneGranted = false)

        // The clock-in itself still happens — the volunteer keeps taking phone calls.
        assertTrue(requests.contains("POST /api/hubs/$HUB_A/shifts/clock-in"))
        // But this device is deliberately NOT put into parallel ringing: ringing a device that
        // cannot capture audio only takes the call away from a volunteer who could answer it.
        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
        verify(exactly = 0) { core.addAccount(any()) }
        assertTrue(requests.none { it == "GET /api/telephony/sip-token" })
        assertEquals(R.string.incoming_call_microphone_required, vm.uiState.value.callSetupErrorRes)
    }

    @Test
    fun `retrying call setup without the microphone is refused, not retried`() {
        val vm = shiftsViewModel()

        vm.retryCallSetup(microphoneGranted = false)

        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
        assertTrue(requests.none { it == "GET /api/telephony/sip-token" })
        assertEquals(R.string.incoming_call_microphone_required, vm.uiState.value.callSetupErrorRes)
    }

    @Test
    fun `a granted microphone registers as before`() {
        val vm = shiftsViewModel()

        vm.clockIn(microphoneGranted = true)

        assertEquals(setOf(HUB_A, HUB_B), linphoneService.registeredHubIds())
        assertNull(vm.uiState.value.callSetupErrorRes)
    }

    @Test
    fun `dashboard clockIn without the microphone registers nothing`() {
        val vm = dashboardViewModel()

        vm.clockIn(microphoneGranted = false)

        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
        verify(exactly = 0) { core.addAccount(any()) }
        assertEquals(R.string.incoming_call_microphone_required, vm.uiState.value.errorRes)
    }

    // ---- Credential renewal before the TURN credential expires ----

    @Test
    fun `a failed credential renewal is retried rather than abandoned`() {
        // A credential close to expiry, so the renewal timer is at its floor.
        sipTokenResponse = sipTokenOk(iceServers = expiringTurnIceServers())
        val vm = shiftsViewModel()
        vm.clockIn()
        assertEquals(setOf(HUB_A, HUB_B), linphoneService.registeredHubIds())
        val afterClockIn = sipTokenFetches()

        // The renewal fetch fails. Before this fix nothing retried, so the TURN credential — the
        // one a symmetric-NAT volunteer needs — stayed stale for the rest of the shift while the
        // device still showed as registered.
        sipTokenResponse = FakeResponse(500, """{"error":"boom"}""")
        scheduler.advanceTimeBy(SipRegistrar.MIN_REFRESH_DELAY_MS + 1_000)
        scheduler.runCurrent()
        assertEquals("the renewal was attempted", afterClockIn + 1, sipTokenFetches())

        // And the retry happens.
        sipTokenResponse = sipTokenOk()
        scheduler.advanceTimeBy(SipRegistrar.RENEWAL_RETRY_DELAY_MS + 1_000)
        scheduler.runCurrent()
        assertEquals("the failed renewal was retried", afterClockIn + 2, sipTokenFetches())
        assertEquals(setOf(HUB_A, HUB_B), linphoneService.registeredHubIds())
    }

    @Test
    fun `clocking out stops the renewal timer`() {
        sipTokenResponse = sipTokenOk(iceServers = expiringTurnIceServers())
        val vm = shiftsViewModel()
        vm.clockIn()
        val afterClockIn = sipTokenFetches()

        vm.clockOut()
        scheduler.advanceTimeBy(SipRegistrar.MIN_REFRESH_DELAY_MS * 4)
        scheduler.runCurrent()

        assertEquals("no renewal after clocking out", afterClockIn, sipTokenFetches())
    }

    @Test
    fun `a STUN-only credential arms no renewal timer`() {
        sipTokenResponse = sipTokenOk(iceServers = STUN_ONLY_ICE_SERVERS)
        val vm = shiftsViewModel()
        vm.clockIn()
        val afterClockIn = sipTokenFetches()

        // Nothing expires, so there is nothing to renew.
        scheduler.advanceTimeBy(SipRegistrar.MIN_REFRESH_DELAY_MS * 10)
        scheduler.runCurrent()
        assertEquals(afterClockIn, sipTokenFetches())
    }

    private fun sipTokenFetches() = requests.count { it == "GET /api/telephony/sip-token" }

    // ---- Core-global settings vs multiple hubs ----

    @Test
    fun `a hub needing different media encryption is refused, not imposed on a live one`() {
        shiftsViewModel().clockIn()
        val liveHubs = linphoneService.registeredHubIds()
        assertEquals(setOf(HUB_A, HUB_B), liveHubs)

        // liblinphone has ONE media-encryption setting for every account, so honouring a
        // newcomer would silently break the media leg of a hub already answering calls.
        val conflicting = sipParams("vol_other", "pw").copy(mediaEncryption = "srtp")
        val failure = runCatching { linphoneService.registerHubAccount("hub-c", conflicting) }
        assertTrue("expected a refusal, got ${failure.getOrNull()}", failure.isFailure)
        assertEquals("the live hubs keep their registration", liveHubs, linphoneService.registeredHubIds())
    }

    @Test
    fun `a hub publishing a different trust anchor is refused, not imposed on a live one`() {
        shiftsViewModel().clockIn()
        val liveHubs = linphoneService.registeredHubIds()

        val other = sipParams("vol_other", "pw").copy(
            tlsTrustAnchorPem = "-----BEGIN CERTIFICATE-----\nT3RoZXI=\n-----END CERTIFICATE-----\n",
        )
        val failure = runCatching { linphoneService.registerHubAccount("hub-c", other) }
        assertTrue("expected a refusal, got ${failure.getOrNull()}", failure.isFailure)
        assertEquals(liveHubs, linphoneService.registeredHubIds())
        // The store the live registration verifies against is untouched.
        assertEquals(listOf(TRUST_ANCHOR_PEM), installedRootCas)
    }

    // ---- ICE server URI parsing (RFC 7064/7065: no "//", so a URL parser mis-reads them) ----

    @Test
    fun `STUN and TURN URIs parse into scheme, host-port and transport`() {
        val stun = SipIceServer("stun:turn.example.org:3478")
        assertEquals("stun", stun.scheme)
        assertEquals("turn.example.org:3478", stun.hostAndPort)
        assertNull(stun.turnTransport)
        assertFalse(stun.isTurnRelay)

        val turn = SipIceServer("turn:turn.example.org:3478?transport=tcp", "1700000000:vol_x", "pw")
        assertEquals("turn", turn.scheme)
        assertEquals("turn.example.org:3478", turn.hostAndPort)
        assertEquals("tcp", turn.turnTransport)
        assertTrue(turn.isTurnRelay)
        assertEquals(1_700_000_000L, turn.turnCredentialExpiresAt)

        // A relay with no credential is not a relay: liblinphone would allocate nothing.
        assertFalse(SipIceServer("turn:turn.example.org:3478").isTurnRelay)
    }

    @Test
    fun `the soonest TURN expiry is the one the client renews against`() {
        val params = sipParams(SIP_USERNAME, SIP_PASSWORD).copy(
            iceServers = listOf(
                SipIceServer("stun:$TURN_HOST"),
                SipIceServer("turn:$TURN_HOST?transport=udp", "2000000000:vol_x", "pw"),
                SipIceServer("turn:$TURN_HOST?transport=tcp", "1900000000:vol_x", "pw"),
            ),
        )
        assertEquals(1_900_000_000L, params.turnCredentialExpiresAt)
        assertNull(sipParams(SIP_USERNAME, SIP_PASSWORD).turnCredentialExpiresAt)
    }

    private fun dashboardViewModel(): DashboardViewModel {
        val webSocketService = mockk<WebSocketService>(relaxed = true)
        every { webSocketService.connectionState } returns
            MutableStateFlow(WebSocketService.ConnectionState.DISCONNECTED)
        every { webSocketService.typedEvents } returns MutableSharedFlow<AttributedHubEvent<LlamenosEvent>>()
        return DashboardViewModel(
            cryptoService,
            webSocketService,
            apiService,
            activeHubState,
            mockk(relaxed = true),
            shiftClockRepository,
            sipRegistrar,
            mockk<HubRepository>(relaxed = true),
            mockPushRegistrationManager(),
            EndedCallHold(),
            mockk<SessionState>(relaxed = true),
        )
    }

    @Test
    fun `dashboard clockIn registers every member hub`() {
        val vm = dashboardViewModel()

        vm.clockIn()

        assertEquals(setOf(HUB_A, HUB_B), linphoneService.registeredHubIds())
        assertEquals(SIP_PASSWORD, sipAuthInfo().password)
        verify(exactly = 1) { core.addAccount(accounts.single()) }
    }

    @Test
    fun `hubs with distinct SIP identities each get their own account and AuthInfo`() {
        linphoneService.registerHubAccount(HUB_A, sipParams(username = "vol_a", password = "pw-a"))
        linphoneService.registerHubAccount(HUB_B, sipParams(username = "vol_b", password = "pw-b"))

        assertEquals(listOf("pw-a", "pw-b"), authInfos.map { it.password })
        assertEquals(2, accounts.size)
        accounts.forEach { verify(exactly = 1) { core.addAccount(it) } }
        assertEquals(setOf(HUB_A, HUB_B), linphoneService.registeredHubIds())
    }

    @Test
    fun `clockOut unregisters every account and drops its credentials`() {
        val vm = shiftsViewModel()
        vm.clockIn()
        val account = accounts.single()
        val authInfo = sipAuthInfo().authInfo

        vm.clockOut()

        verify { core.removeAccount(account) }
        verify { core.removeAuthInfo(authInfo) }
        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
        assertEquals(emptyMap<String, RegistrationState>(), linphoneService.registrationStates.value)
    }

    @Test
    fun `phone-only call preference registers nothing and reports no error`() {
        sipTokenResponse =
            FakeResponse(400, """{"error":"Call preference is set to phone only. Enable VoIP in settings."}""")
        val vm = shiftsViewModel()

        vm.clockIn()

        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
        verify(exactly = 0) { core.addAccount(any()) }
        assertNull(vm.uiState.value.callSetupErrorRes)
    }

    @Test
    fun `a failed credential fetch is surfaced instead of swallowed`() {
        sipTokenResponse = FakeResponse(500, """{"error":"boom"}""")
        val vm = shiftsViewModel()

        vm.clockIn()

        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
        assertEquals(R.string.dashboard_error_in_app_calls_unavailable, vm.uiState.value.callSetupErrorRes)
    }

    @Test
    fun `registration state follows liblinphone's account callbacks`() {
        shiftsViewModel().clockIn()
        val account = accounts.single()
        val listener = accountListeners.getValue(account)

        listener.onRegistrationStateChanged(account, RegistrationState.Ok, "Registration successful")
        assertEquals(
            mapOf(HUB_A to RegistrationState.Ok, HUB_B to RegistrationState.Ok),
            linphoneService.registrationStates.value,
        )

        listener.onRegistrationStateChanged(account, RegistrationState.Failed, "Unauthorized")
        assertEquals(RegistrationState.Failed, linphoneService.registrationStates.value[HUB_A])
        assertEquals(RegistrationState.Failed, linphoneService.registrationStates.value[HUB_B])
    }

    // ---- Clock state is per hub: clocking out of one hub keeps the others ringing ----
    //
    // Both view models catch a failed clock request into their UI state, so a failure there
    // used to surface only as a wrong `clockedIn` set further down. Each action is checked on
    // its own, so a failing request is reported as the failing request.

    /** Fails on a clock action's own error rather than on the state it left behind. */
    private fun ShiftsViewModel.assertClockSucceeded(action: String) =
        assertNull("$action failed: ${uiState.value.error}", uiState.value.error)

    private fun DashboardViewModel.assertClockSucceeded(action: String) =
        assertNull("$action failed (errorRes=${uiState.value.errorRes})", uiState.value.errorRes)

    @Test
    fun `clocking out of one hub keeps registrations while still clocked in to another`() {
        val vm = shiftsViewModel()
        vm.clockIn()
        vm.assertClockSucceeded("clock-in to $HUB_A")
        activeHubId.value = HUB_B
        vm.clockIn()
        vm.assertClockSucceeded("clock-in to $HUB_B")
        val account = accounts.single()

        vm.clockOut()
        vm.assertClockSucceeded("clock-out of $HUB_B")

        assertEquals(setOf(HUB_A), shiftClockRepository.clockedIn.value.keys)
        assertEquals(setOf(HUB_A, HUB_B), linphoneService.registeredHubIds())
        verify(exactly = 0) { core.removeAccount(account) }
    }

    @Test
    fun `clocking out of the last clocked-in hub unregisters`() {
        val vm = shiftsViewModel()
        vm.clockIn()
        vm.assertClockSucceeded("clock-in to $HUB_A")
        activeHubId.value = HUB_B
        vm.clockIn()
        vm.assertClockSucceeded("clock-in to $HUB_B")
        vm.clockOut()
        vm.assertClockSucceeded("clock-out of $HUB_B")
        activeHubId.value = HUB_A

        vm.clockOut()
        vm.assertClockSucceeded("clock-out of $HUB_A")

        assertEquals(emptyMap<String, String>(), shiftClockRepository.clockedIn.value)
        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
        verify { core.removeAccount(accounts.single()) }
    }

    @Test
    fun `a clock-out that leaves a hub clocked in retries a registration that had failed`() {
        sipTokenResponse = FakeResponse(500, """{"error":"boom"}""")
        val vm = shiftsViewModel()
        vm.clockIn()
        vm.assertClockSucceeded("clock-in to $HUB_A")
        activeHubId.value = HUB_B
        vm.clockIn()
        vm.assertClockSucceeded("clock-in to $HUB_B")
        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
        assertEquals(R.string.dashboard_error_in_app_calls_unavailable, vm.uiState.value.callSetupErrorRes)

        sipTokenResponse = sipTokenOk()
        vm.clockOut()
        vm.assertClockSucceeded("clock-out of $HUB_B")

        assertEquals(setOf(HUB_A), shiftClockRepository.clockedIn.value.keys)
        assertEquals(setOf(HUB_A, HUB_B), linphoneService.registeredHubIds())
        assertNull(vm.uiState.value.callSetupErrorRes)
    }

    @Test
    fun `dashboard clockOut of one hub keeps registrations while another is clocked in`() {
        val vm = dashboardViewModel()
        vm.clockIn()
        vm.assertClockSucceeded("clock-in to $HUB_A")
        activeHubId.value = HUB_B
        vm.clockIn()
        vm.assertClockSucceeded("clock-in to $HUB_B")

        vm.clockOut()
        vm.assertClockSucceeded("clock-out of $HUB_B")

        assertEquals(setOf(HUB_A), shiftClockRepository.clockedIn.value.keys)
        assertEquals(setOf(HUB_A, HUB_B), linphoneService.registeredHubIds())

        activeHubId.value = HUB_A
        vm.clockOut()
        vm.assertClockSucceeded("clock-out of $HUB_A")

        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
    }

    // ---- Active hub switch: answer path only ----

    /**
     * An inbound INVITE as the PBX sends it: a SIP Call-ID minted for the leg, and the push
     * ref the bridge stamps in `X-Llamenos-Push-Ref`. The two are unrelated values.
     */
    private fun incomingCall(sipCallId: String, pushRef: String?): Call {
        val callLog = mockk<CallLog>()
        every { callLog.callId } returns sipCallId
        val remoteParams = mockk<CallParams>()
        every { remoteParams.getCustomHeader(any()) } returns null
        every { remoteParams.getCustomHeader("X-Llamenos-Push-Ref") } returns pushRef
        val call = mockk<Call>()
        every { call.callLog } returns callLog
        every { call.remoteParams } returns remoteParams
        every { call.dir } returns Call.Dir.Incoming
        // The ring path (main's inbound-calling feature) reads these on IncomingReceived.
        every { call.remoteAddress } returns mockk<Address>(relaxed = true)
        every { call.toAddress } returns mockk<Address>(relaxed = true)
        return call
    }

    @Test
    fun `ringing does not switch the active hub`() {
        linphoneService.associateHubAccountForTesting(HUB_B, mockk(relaxed = true))
        linphoneService.storePendingCallHub(PUSH_REF, HUB_B)
        every { cryptoService.isUnlocked } returns true

        coreListener.captured.onCallStateChanged(core, incomingCall(SIP_CALL_ID, PUSH_REF), Call.State.IncomingReceived, "")

        coVerify(exactly = 0) { activeHubState.setActiveHub(any()) }
    }

    @Test
    fun `answering with the app unlocked switches to the pushed call's hub`() {
        linphoneService.associateHubAccountForTesting(HUB_B, mockk(relaxed = true))
        linphoneService.storePendingCallHub(PUSH_REF, HUB_B)
        every { cryptoService.isUnlocked } returns true
        val call = incomingCall(SIP_CALL_ID, PUSH_REF)

        coreListener.captured.onCallStateChanged(core, call, Call.State.IncomingReceived, "")
        coVerify(exactly = 0) { activeHubState.setActiveHub(any()) }

        coreListener.captured.onCallStateChanged(core, call, Call.State.Connected, "")
        coVerify(exactly = 1) { activeHubState.setActiveHub(HUB_B) }
    }

    @Test
    fun `answering while the app is locked leaves the active hub alone`() {
        linphoneService.associateHubAccountForTesting(HUB_B, mockk(relaxed = true))
        linphoneService.storePendingCallHub(PUSH_REF, HUB_B)
        every { cryptoService.isUnlocked } returns false
        val call = incomingCall(SIP_CALL_ID, PUSH_REF)

        coreListener.captured.onCallStateChanged(core, call, Call.State.IncomingReceived, "")
        coreListener.captured.onCallStateChanged(core, call, Call.State.Connected, "")

        coVerify(exactly = 0) { activeHubState.setActiveHub(any()) }
    }

    // ---- Removing the identity (#4295) ----

    @Test
    fun `signing out ends calls, unregisters every account and drops its credentials`() {
        shiftsViewModel().clockIn()
        linphoneService.storePendingCallHub(PUSH_REF, HUB_B)
        linphoneService.storePendingCallHub("another-push", HUB_A)
        val call = incomingCall(SIP_CALL_ID, PUSH_REF)
        coreListener.captured.onCallStateChanged(core, call, Call.State.IncomingReceived, "")
        assertEquals(HUB_B, linphoneService.ringingCallHubIdForTesting(SIP_CALL_ID))

        sipRegistrar.signOut()

        verify(exactly = 1) { core.terminateAllCalls() }
        verify(exactly = 1) { core.removeAccount(accounts.single()) }
        authInfos.forEach { created -> verify(exactly = 1) { core.removeAuthInfo(created.authInfo) } }
        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
        assertEquals(emptyMap<String, RegistrationState>(), linphoneService.registrationStates.value)
        assertNull("no announced call is kept", linphoneService.pushedCallHubIdForTesting("another-push"))
        assertNull("nor a ringing one", linphoneService.ringingCallHubIdForTesting(SIP_CALL_ID))
        assertFalse("there is nothing left to answer", linphoneService.acceptIncomingCall())
        verify(exactly = 1) { notifier.cancelAll() }
    }

    @Test
    fun `signing out still unregisters when liblinphone fails to end the calls`() {
        shiftsViewModel().clockIn()
        every { core.terminateAllCalls() } throws IllegalStateException("native failure")

        sipRegistrar.signOut()

        verify(exactly = 1) { core.removeAccount(accounts.single()) }
        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
    }

    /** liblinphone cannot go back to its bundled anchors, so only a new Core can. */
    @Test
    fun `signing out leaves no trust anchor for the next server`() {
        shiftsViewModel().clockIn()
        assertEquals(listOf(TRUST_ANCHOR_PEM), installedRootCas)
        val nextCore = mockk<Core>(relaxed = true)
        every { nextCore.audioPayloadTypes } returns emptyArray()
        every { nextCore.isMediaEncryptionSupported(any()) } returns true
        every { nextCore.isMediaEncryptionMandatory } returns true
        every { factory.createCore(any(), any(), any()) } returns nextCore

        sipRegistrar.signOut()

        verify(exactly = 1) { core.stop() }
        verify(exactly = 1) { nextCore.start() }
        verify { nextCore.verifyServerCertificates(true) }
        // The same anchor again, for an identity on the same server: it goes on the new Core.
        linphoneService.registerHubAccount(HUB_A, sipParams(SIP_USERNAME, SIP_PASSWORD))
        verify(exactly = 1) { nextCore.setRootCaData(TRUST_ANCHOR_PEM) }
        assertEquals(setOf(HUB_A), linphoneService.registeredHubIds())
    }

    @Test
    fun `signing out keeps the core when no trust anchor was installed`() {
        sipTokenResponse = sipTokenOk(trustAnchor = null)
        shiftsViewModel().clockIn()

        sipRegistrar.signOut()

        verify(exactly = 0) { core.stop() }
        verify(exactly = 1) { factory.createCore(any(), any(), any()) }
    }

    @Test
    fun `signing out stops the renewal timer`() {
        sipTokenResponse = sipTokenOk(iceServers = expiringTurnIceServers())
        shiftsViewModel().clockIn()
        val afterClockIn = sipTokenFetches()

        sipRegistrar.signOut()
        scheduler.advanceTimeBy(SipRegistrar.MIN_REFRESH_DELAY_MS * 4)
        scheduler.runCurrent()

        assertEquals("no renewal for an identity that is gone", afterClockIn, sipTokenFetches())
    }

    /** The server's answer is on its way when the identity goes: it must not register it again. */
    @Test
    fun `a registration under way when the identity is removed registers nothing`() {
        onHubsRequest = { sipRegistrar.signOut() }

        val result = runBlocking { sipRegistrar.registerMemberHubs() }

        assertTrue("$result", result is SipRegistrar.Result.NotAvailable)
        assertEquals(emptyList<Account>(), accounts)
        assertEquals(emptySet<String>(), linphoneService.registeredHubIds())
    }

    private companion object {
        /** Never resolved or connected to: [backend] answers before OkHttp's connect step. */
        const val HUB_URL = "http://hub.test"
        const val HUB_A = "hub-a"
        const val HUB_B = "hub-b"
        /** The VoIP push's `call-id`: the server's opaque pushRef, never a SIP Call-ID. */
        const val PUSH_REF = "5e1f0a9c3b7d42e8a1c6f0b9d2e4a7c3"
        const val SIP_CALL_ID = "b1c2d3e4f5@pbx.example.org"
        const val SIP_USERNAME = "vol_0123456789abcdef"
        const val SIP_PASSWORD = "s3cret-sip-password"
        const val SIP_DOMAIN = "sip.example.org"

        val HUBS_JSON = """
            {"hubs":[
              {"id":"$HUB_A","name":"Hub A","slug":"hub-a","status":"active","timezone":"UTC","createdBy":"admin",
               "createdAt":"2026-09-01T00:00:00Z","updatedAt":"2026-09-01T00:00:00Z"},
              {"id":"$HUB_B","name":"Hub B","slug":"hub-b","status":"active","timezone":"UTC","createdBy":"admin",
               "createdAt":"2026-09-01T00:00:00Z","updatedAt":"2026-09-01T00:00:00Z"}
            ]}
        """.trimIndent()

        /** A TURN credential's expiry, far enough out that the renewal timer never fires here. */
        const val TURN_EXPIRY = 4_000_000_000L
        const val TURN_USERNAME = "$TURN_EXPIRY:$SIP_USERNAME"
        // Low-entropy and self-describing on purpose: a base64-looking literal here is
        // indistinguishable from a real credential to a secret scanner, and nothing in this
        // test decodes it.
        const val TURN_CREDENTIAL = "not-a-real-turn-credential"
        const val TURN_HOST = "turn.example.org:3478"

        /**
         * A certificate-shaped PEM. Only its structure matters here — liblinphone is mocked, so
         * nothing parses it — but it has to be structurally what the server publishes, because
         * the service refuses anything that is not a certificate.
         */
        val TRUST_ANCHOR_PEM = "-----BEGIN CERTIFICATE-----\nMIIBtestanchor\n-----END CERTIFICATE-----\n"

        /** CoTURN's ICE servers as `telephony/registrar.ts` mints them: STUN + TURN udp/tcp. */
        val TURN_ICE_SERVERS = """
            [{"url":"stun:$TURN_HOST"},
             {"url":"turn:$TURN_HOST?transport=udp","username":"$TURN_USERNAME",
              "credential":"$TURN_CREDENTIAL"},
             {"url":"turn:$TURN_HOST?transport=tcp","username":"$TURN_USERNAME",
              "credential":"$TURN_CREDENTIAL"}]
        """.trimIndent()

        /**
         * ICE servers whose TURN credential expires immediately, so the renewal timer lands on
         * [SipRegistrar.MIN_REFRESH_DELAY_MS] and a test can advance to it.
         */
        fun expiringTurnIceServers(): String {
            val expiry = System.currentTimeMillis() / 1000
            return """
                [{"url":"stun:$TURN_HOST"},
                 {"url":"turn:$TURN_HOST?transport=udp","username":"$expiry:$SIP_USERNAME",
                  "credential":"$TURN_CREDENTIAL"}]
            """.trimIndent()
        }

        /** What the server sends when TURN_HOST/TURN_SECRET are unset: honest STUN only. */
        val STUN_ONLY_ICE_SERVERS = """[{"url":"stun:$SIP_DOMAIN:3478"}]"""

        private fun jsonString(value: String): String =
            "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n") + "\""

        /**
         * The shape `apps/worker/telephony/registrar.ts` actually returns for `provider:
         * asterisk`: TLS transport, DTLS-SRTP (matching the `media_encryption: dtls` it
         * provisions on the PJSIP endpoint), CoTURN ICE servers with time-limited credentials,
         * and the SIP edge's public TLS trust anchor.
         */
        fun sipTokenOk(
            mediaEncryption: String = "dtls-srtp",
            iceServers: String = TURN_ICE_SERVERS,
            trustAnchor: String? = TRUST_ANCHOR_PEM,
        ): FakeResponse {
            val anchor = trustAnchor?.let { ",\"tlsTrustAnchorPem\":${jsonString(it)}" } ?: ""
            return FakeResponse(
                200,
                "{\"provider\":\"asterisk\",\"sip\":{" +
                    "\"domain\":\"$SIP_DOMAIN\",\"transport\":\"tls\"," +
                    "\"username\":\"$SIP_USERNAME\",\"password\":\"$SIP_PASSWORD\"," +
                    "\"iceServers\":$iceServers," +
                    "\"mediaEncryption\":\"$mediaEncryption\"$anchor}}",
            )
        }

        fun sipParams(username: String, password: String) = SipAccountParams(
            domain = SIP_DOMAIN,
            transport = "tls",
            username = username,
            password = password,
            mediaEncryption = "dtls-srtp",
            tlsTrustAnchorPem = TRUST_ANCHOR_PEM,
        )
    }
}

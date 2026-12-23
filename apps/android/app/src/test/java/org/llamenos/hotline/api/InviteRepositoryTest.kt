package org.llamenos.hotline.api

import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.crypto.AuthToken
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.hotline.hub.HubChainService
import org.llamenos.protocol.InviteAnchor
import java.io.IOException

/**
 * Wire behaviour of [InviteRepository] against a real [ApiService] and
 * [MockWebServer] replaying apps/worker/routes/invites.ts.
 *
 * Covers the redemption contract that matters for #1345:
 *  - POST goes to the NON-hub-scoped /api/invites/redeem (the server resolves
 *    the invite's hub itself)
 *  - the body is { code, pubkey, timestamp, token } with a NORMALIZED
 *    (lowercase) code and NO nonce field — the token is signed over the
 *    nonce-less device-auth message
 *  - HTTP error statuses surface as [ApiException] with the status in
 *    [ApiException.code] for the ViewModel to classify
 */
@OptIn(ExperimentalCoroutinesApi::class)
class InviteRepositoryTest {

    private val code = "3f6f8f2c-9f3e-4a2b-b1c1-2d4e6f8091a2"
    private val signingPubkey = "ab".repeat(32)
    private val hub = "0d9c1f7e-1111-4222-8333-444455556666"
    private val anchor = InviteAnchor(hash = "e".repeat(64), hub = hub, seq = 7)
    private val link = "https://hub.example.org/onboarding?code=$code&anchor=$hub.7.${"e".repeat(64)}"
    private val bare = ValidatedInvite(code = code, hubId = hub, anchor = null)
    private val anchored = ValidatedInvite(code = code, hubId = hub, anchor = anchor)
    private lateinit var hubChain: HubChainService

    private lateinit var server: MockWebServer
    private lateinit var cryptoService: CryptoService
    private lateinit var repository: InviteRepository

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        val store = InMemoryKeyValueStore()
        store.store(KeystoreService.KEY_HUB_URL, server.url("/").toString().trimEnd('/'))
        // An active hub must NOT leak into the redeem path.
        val activeHubState = mockk<ActiveHubState>(relaxed = true)
        every { activeHubState.activeHubId } returns MutableStateFlow("hub-a")
        val apiService = ApiService(
            authInterceptor = mockk(relaxed = true),
            retryInterceptor = mockk(relaxed = true),
            keystoreService = store,
            activeHubState = activeHubState,
        ).also {
            it.client = OkHttpClient()
            it.ioDispatcher = UnconfinedTestDispatcher()
        }
        cryptoService = mockk()
        coEvery {
            cryptoService.createAuthTokenWithoutNonce("POST", "/api/invites/redeem")
        } returns AuthToken(
            pubkey = signingPubkey,
            timestamp = 1_700_000_000_000L,
            token = "cd".repeat(64),
            nonce = null,
        )
        hubChain = mockk()
        coEvery { hubChain.trustInviteAnchor(any()) } returns Unit
        repository = InviteRepository(apiService, cryptoService, hubChain)
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun validated(hubId: String? = hub) =
        MockResponse().setResponseCode(200).setBody(
            if (hubId == null) """{"valid":true,"name":"Ana"}""" else """{"valid":true,"name":"Ana","hubId":"$hubId"}""",
        )

    private fun ok(body: String = """{"ok":true,"hubId":"$hub","pending":true}""") =
        MockResponse().setResponseCode(200).setBody(body)

    @Test
    fun `redeem posts the nonce-less signed body to the non-hub-scoped route`() = runTest {
        server.enqueue(ok())

        val result = repository.redeemInvite(bare)

        assertTrue(result.isSuccess)
        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/invites/redeem", request.path)

        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals(code, body.getValue("code").jsonPrimitive.content)
        assertEquals(signingPubkey, body.getValue("pubkey").jsonPrimitive.content)
        assertEquals(1_700_000_000_000L, body.getValue("timestamp").jsonPrimitive.long)
        assertEquals("cd".repeat(64), body.getValue("token").jsonPrimitive.content)
        // The redeem schema has no nonce field — its absence is what makes the
        // token unusable against every nonce-bearing endpoint.
        assertFalse("nonce" in body)
    }

    @Test
    fun `validateAndRedeem extracts the code from a pasted invite link, normalizes case and validates first`() = runTest {
        server.enqueue(validated())
        server.enqueue(ok())
        val link = "https://hub.example.org/onboarding?code=${code.uppercase()}"

        val result = repository.validateAndRedeem(link)

        assertTrue(result.isSuccess)
        assertEquals("/api/invites/validate/$code", server.takeRequest().path)
        val body = Json.parseToJsonElement(server.takeRequest().body.readUtf8()).jsonObject
        assertEquals(code, body.getValue("code").jsonPrimitive.content)
    }

    @Test
    fun `validateAndRedeem with no code anywhere fails before any request`() = runTest {
        val result = repository.validateAndRedeem("not-a-code")

        assertEquals(400, (result.exceptionOrNull() as ApiException).code)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun `validateAndRedeem refuses an invite the hub says cannot be redeemed, and sends no redemption`() = runTest {
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"valid":false,"error":"expired"}"""))

        val result = repository.validateAndRedeem(code)

        assertEquals(410, (result.exceptionOrNull() as ApiException).code)
        assertEquals(1, server.requestCount)
    }

    @Test
    fun `invalid code surfaces as ApiException 400`() = runTest {
        server.enqueue(MockResponse().setResponseCode(400).setBody("""{"error":"Invalid invite code"}"""))

        val result = repository.redeemInvite(bare)

        val error = result.exceptionOrNull()
        assertTrue(error is ApiException)
        assertEquals(400, (error as ApiException).code)
    }

    @Test
    fun `unknown code surfaces as ApiException 404`() = runTest {
        server.enqueue(MockResponse().setResponseCode(404).setBody("""{"error":"Invite not found"}"""))

        val result = repository.redeemInvite(bare)

        assertEquals(404, (result.exceptionOrNull() as ApiException).code)
    }

    @Test
    fun `expired or used invite surfaces as ApiException 410`() = runTest {
        server.enqueue(MockResponse().setResponseCode(410).setBody("""{"error":"Invite expired"}"""))

        val result = repository.redeemInvite(bare)

        assertEquals(410, (result.exceptionOrNull() as ApiException).code)
    }

    @Test
    fun `rate limit surfaces as ApiException 429`() = runTest {
        server.enqueue(MockResponse().setResponseCode(429).setBody("""{"error":"Too many requests"}"""))

        val result = repository.redeemInvite(bare)

        assertEquals(429, (result.exceptionOrNull() as ApiException).code)
    }

    @Test
    fun `wrong hub invite rejection still surfaces as ApiException`() = runTest {
        // Invites are hub-bound server-side; a code issued for another hub is
        // rejected with the same public shape (status varies, never a success).
        server.enqueue(MockResponse().setResponseCode(400).setBody("""{"error":"Invite not valid for this hub"}"""))

        val result = repository.redeemInvite(bare)

        assertTrue(result.isFailure)
        assertTrue(result.exceptionOrNull() is ApiException)
    }

    @Test
    fun `unreachable hub surfaces as IOException`() = runTest {
        server.shutdown()

        val result = repository.redeemInvite(bare)

        assertTrue(result.isFailure)
        assertTrue(result.exceptionOrNull() is IOException)
    }

    @Test
    fun `ok response body does not confuse success`() = runTest {
        server.enqueue(ok())

        val result = repository.redeemInvite(bare)

        assertTrue(result.isSuccess)
    }

    // ── The link's anchor (wire spec §5.7, #3133) ──

    @Test
    fun `redeeming an invite link makes its anchor this device's trusted anchor for the hub`() = runTest {
        server.enqueue(ok())
        assertTrue(repository.redeemInvite(anchored).isSuccess)
        coVerify(exactly = 1) { hubChain.trustInviteAnchor(anchor) }
    }

    @Test
    fun `validateAndRedeem pins a link's anchor for the hub its validation named`() = runTest {
        server.enqueue(validated())
        server.enqueue(ok())
        assertTrue(repository.validateAndRedeem(link).isSuccess)
        coVerify(exactly = 1) { hubChain.trustInviteAnchor(anchor) }
    }

    @Test
    fun `a bare code pins nothing`() = runTest {
        server.enqueue(ok())
        assertTrue(repository.redeemInvite(bare).isSuccess)
        coVerify(exactly = 0) { hubChain.trustInviteAnchor(any()) }
    }

    // #3975: a link pairing a valid code with another hub's anchor would pin a wrong
    // anchor for that other hub on a fresh device, which would then see that hub as
    // forked until it is wiped.

    @Test
    fun `an anchor naming another hub than the validated one is refused before anything is pinned or sent`() = runTest {
        for (validatedHub in listOf("another-hub", null)) {
            val error = repository.redeemInvite(ValidatedInvite(code = code, hubId = validatedHub, anchor = anchor)).exceptionOrNull()
            assertTrue("$error", error is InviteHubMismatchException)
        }
        assertEquals(0, server.requestCount)
        coVerify(exactly = 0) { hubChain.trustInviteAnchor(any()) }
        coVerify(exactly = 0) { cryptoService.createAuthTokenWithoutNonce(any(), any()) }
    }

    @Test
    fun `validateAndRedeem refuses a link whose anchor is not the validated hub's, sending only the validation`() = runTest {
        for (validatedHub in listOf("another-hub", null)) {
            server.enqueue(validated(validatedHub))
            val error = repository.validateAndRedeem(link).exceptionOrNull()
            assertTrue("$error", error is InviteHubMismatchException)
        }
        assertEquals(2, server.requestCount)
        coVerify(exactly = 0) { hubChain.trustInviteAnchor(any()) }
    }

    @Test
    fun `validateAndRedeem refuses a link whose anchor is malformed, rather than redeeming it as a bare code`() = runTest {
        val e = "e".repeat(64)
        for (bad in listOf("anchor=", "anchor", "anchor=$hub.0.$e", "anchor=$hub.7.${e.uppercase()}", "anchor=$hub.7.$e&anchor=$hub.7.$e")) {
            val error = repository.validateAndRedeem("https://hub.example.org/onboarding?code=$code&$bad").exceptionOrNull()
            assertEquals(bad, 400, (error as ApiException).code)
        }
        assertEquals(0, server.requestCount)
        coVerify(exactly = 0) { hubChain.trustInviteAnchor(any()) }
    }

    @Test
    fun `an anchor naming another hub than the one the server admitted this device to is refused and pinned for both`() = runTest {
        server.enqueue(ok("""{"ok":true,"hubId":"another-hub","pending":true}"""))
        val error = repository.redeemInvite(anchored).exceptionOrNull()
        assertTrue("$error", error is HubChainService.AnchorForkException)
        // The link's hub is never left to first use because of what the server answered.
        coVerify(exactly = 1) { hubChain.trustInviteAnchor(anchor) }
        // Nor is the other one: its chain cannot contain the link the inviter vouched for.
        coVerify(exactly = 1) { hubChain.trustInviteAnchor(InviteAnchor(hash = anchor.hash, hub = "another-hub", seq = anchor.seq)) }
    }

    @Test
    fun `the anchor is pinned before the redemption is sent, whatever the answer`() = runTest {
        // The user can enter the app after any of these, so none may leave the hub to first use.
        val answers = listOf(
            MockResponse().setResponseCode(410).setBody("""{"error":"Invite expired"}"""),
            MockResponse().setResponseCode(502),
            MockResponse().setResponseCode(200).setBody("<html>"),
            MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST),
        )
        val sentWhenPinned = mutableListOf<Int>()
        coEvery { hubChain.trustInviteAnchor(anchor) } answers { sentWhenPinned += server.requestCount }
        for (answer in answers) {
            val alreadySent = server.requestCount
            server.enqueue(answer)
            assertTrue(repository.redeemInvite(anchored).isFailure)
            assertEquals(alreadySent, sentWhenPinned.last())
            assertTrue(server.requestCount > alreadySent)
        }
        assertEquals(answers.size, sentWhenPinned.size)
    }
}

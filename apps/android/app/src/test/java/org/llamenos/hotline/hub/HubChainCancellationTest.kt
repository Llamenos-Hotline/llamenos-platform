package org.llamenos.hotline.hub

import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeyValueStore
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.protocol.HubChainVerified
import org.llamenos.protocol.SignedHubInvite
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import kotlin.coroutines.CoroutineContext

/**
 * Cancelling work on the hub chain must stop it, and must leave nothing locked (#3653).
 *
 * [HubChainService] is a process-wide singleton whose locks every hub-content save passes
 * through. A lock a caller's coroutine owns is released only when that coroutine is
 * dispatched again, so a caller whose dispatcher stops running — the Compose test
 * dispatcher after a scenario ends — must never be the owner of one.
 *
 * Every step is ordered by a latch or a join; [HANG_SECONDS] only bounds a hang.
 *
 * The crate is stood in for: what is under test is the service's and the runner's own
 * coroutine behaviour. [ApiService] is real, over HTTP.
 */
class HubChainCancellationTest {

    private val signer = "c".repeat(64)
    private val inviter = "d".repeat(64)

    /** A point a test holds a thread at until it [open]s it. */
    private class Gate {
        private val arrived = CountDownLatch(1)
        private val opened = CountDownLatch(1)

        fun pass() {
            arrived.countDown()
            check(opened.await(HANG_SECONDS, TimeUnit.SECONDS)) { "the gate was never opened" }
        }

        fun awaitArrival() = check(arrived.await(HANG_SECONDS, TimeUnit.SECONDS)) { "nothing arrived at the gate" }

        fun open() = opened.countDown()
    }

    /** A UI-like dispatcher that can stop running what it is given, as an unpumped test dispatcher does. */
    private class AbandonableDispatcher : CoroutineDispatcher() {
        private val thread = Executors.newSingleThreadExecutor()
        private val dropped = Semaphore(0)

        @Volatile
        private var abandoned = false

        override fun dispatch(context: CoroutineContext, block: Runnable) {
            if (abandoned) dropped.release() else thread.execute(block)
        }

        /** Returns once everything already running here has finished or suspended. */
        fun awaitIdle() {
            thread.submit {}.get(HANG_SECONDS, TimeUnit.SECONDS)
        }

        fun abandon() {
            abandoned = true
        }

        /** Returns once something has tried to resume here after [abandon]. */
        fun awaitDroppedTask() =
            check(dropped.tryAcquire(HANG_SECONDS, TimeUnit.SECONDS)) { "nothing came back to the abandoned dispatcher" }

        fun close() {
            thread.shutdownNow()
        }
    }

    /** The anchor store, able to hold one read — which holds whatever the reader locked. */
    private class GatedStore(private val inner: KeyValueStore = InMemoryKeyValueStore()) : KeyValueStore by inner {
        @Volatile
        private var next: Gate? = null

        fun holdNextRead() = Gate().also { next = it }

        override fun retrieve(key: String): String? {
            val gate = next
            next = null
            gate?.pass()
            return inner.retrieve(key)
        }
    }

    private lateinit var server: MockWebServer

    /** Whether the server refuses every POST (a chain append). */
    @Volatile
    private var refuseAppends = false

    /** The members the server reports erased. */
    @Volatile
    private var erased = listOf<String>()
    private val requested = CopyOnWriteArrayList<String>()
    private val holds = ConcurrentHashMap<Pair<String, Int>, Gate>()
    private val ui = AbandonableDispatcher()
    private val background = CoroutineScope(Dispatchers.Default)

    /** Holds the [nth] request for [path] inside the server until the gate is opened. */
    private fun hold(path: String, nth: Int = 1) = Gate().also { holds[path to nth] = it }

    private fun chainPath(hub: String) = "/api/hubs/$hub/chain"

    @Before
    fun setUp() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty().substringBefore('?')
                val nth = synchronized(requested) {
                    requested += path
                    requested.count { it == path }
                }
                holds[path to nth]?.pass()
                if (request.method == "POST" && refuseAppends) {
                    return MockResponse().setResponseCode(500).setBody("""{"error":"unavailable"}""")
                }
                val segments = path.split('/')
                val body = when {
                    path.endsWith("/chain") -> """{"links":[{"hub":"${segments[3]}"}],"hasMore":false}"""
                    path.endsWith("/pending-members") -> PENDING_MEMBERS(inviter)
                    path.endsWith("/sigchain") -> """{"links":[]}"""
                    path.endsWith("/erased-members") -> """{"members":${erased.joinToString(",", "[", "]") { "\"$it\"" }}}"""
                    path.endsWith("/keys/grants") -> """{"grants":[]}"""
                    path.endsWith("/keys/grants/index") -> """{"existing":[]}"""
                    else -> return MockResponse().setResponseCode(404).setBody("""{"error":"Not Found"}""")
                }
                return MockResponse().setResponseCode(200).setBody(body)
            }
        }
        server.start()
    }

    @After
    fun tearDown() {
        holds.values.forEach { it.open() }
        ui.close()
        server.shutdown()
    }

    private val apiService: ApiService by lazy {
        val store = InMemoryKeyValueStore()
        store.store(KeystoreService.KEY_HUB_URL, server.url("/").toString().trimEnd('/'))
        ApiService(
            authInterceptor = mockk(relaxed = true),
            retryInterceptor = mockk(relaxed = true),
            keystoreService = store,
            activeHubState = mockk(relaxed = true),
        ).also {
            it.client = OkHttpClient()
            // HTTP runs on the calling thread, so a held request holds its caller.
            it.ioDispatcher = Dispatchers.Unconfined
        }
    }

    private fun verified(hub: String): String {
        val head = """{"seq":1,"hash":"${"1".repeat(64)}"}"""
        val state = """{"bootstrap":1,"bundles":[],"connectors":[],"founder":"$signer","groups":[],""" +
            """"head":$head,"hub":"$hub","members":[],"rotations":[],"userHeads":[]}"""
        return """{"alerts":[],"head":$head,"hub":"$hub","state":$state,"stateHash":"${"0".repeat(64)}"}"""
    }

    /** hub-b's verification has read its anchor and is on to the crate. */
    private val hubBVerifying = CountDownLatch(1)

    private val crypto = mockk<CryptoService> {
        every { signingPubkeyHex } returns signer
        every { isUnlocked } returns true
        every { unlockedState } returns MutableStateFlow(true)
        // The keyring every verification now loads (#2961): this device holds no epoch
        // and no group awaits a rotation, so it adds no link and no grant of its own.
        coEvery { v2Call(any()) } answers {
            when (val op = Json.parseToJsonElement(firstArg<String>()).jsonObject.getValue("op").jsonPrimitive.content) {
                "loadHub" -> "{}"
                "adoptGrants" -> """{"alerts":[]}"""
                "heldEpochs" -> """{"held":[]}"""
                "rotationPending" -> """{"pending":[]}"""
                "pendingGrants" -> """{"grants":[]}"""
                else -> error("unexpected keyring op $op")
            }
        }
        coEvery { hubChainCall(any()) } answers {
            val request = Json.parseToJsonElement(firstArg<String>()).jsonObject
            when (val op = request.getValue("op").jsonPrimitive.content) {
                "usersNamed" -> """{"users":[]}"""
                "verifySigchain" -> """{"activeDevicePubkeys":["$signer"],"headSeq":1,"headHash":"${"1".repeat(64)}"}"""
                "verify" -> {
                    val hub = request.getValue("links").jsonArray[0].jsonObject.getValue("hub").jsonPrimitive.content
                    if (hub == "hub-b") hubBVerifying.countDown()
                    verified(hub)
                }
                "vocabulary" -> """{"roleManagement":"roles:manage","readerPurposes":{}}"""
                "verifyInvite" -> """{"hub":"hub-a","inviter":"$inviter","inviteCodeHash":"h","bundles":[]}"""
                else -> error("unexpected crate op $op")
            }
        }
    }

    private val store = GatedStore()
    private val service by lazy { HubChainService(apiService, crypto, store, GroupKeysService(apiService, crypto, store)) }

    /** [step] returns: a step stuck on a lock nobody will release fails here. */
    private fun completes(what: String, step: suspend () -> Unit) = runBlocking {
        val done = withTimeoutOrNull(TimeUnit.SECONDS.toMillis(HANG_SECONDS)) {
            withContext(Dispatchers.Default) { step() }
        }
        assertTrue("$what never completed: a lock was left held", done != null)
    }

    @Test
    fun `a save completes after the runner is cancelled mid-load behind another verification`() {
        val runner = AdminJobRunner(service, apiService)
        // The runner's job re-reads hub-a's chain, then reads the anchor.
        val midJobRead = hold(chainPath("hub-a"), nth = 2)
        val inviterRead = hold("/api/users/$inviter/sigchain")
        val run = CoroutineScope(ui).launch { runner.run(listOf("hub-a"), signer) }
        midJobRead.awaitArrival()

        // Another hub's verification is reading the anchors when the runner gets there.
        val anchorRead = store.holdNextRead()
        val other = background.async { service.load("hub-b") }
        anchorRead.awaitArrival()
        midJobRead.open()
        ui.awaitIdle()

        // The screen goes away: its dispatcher runs nothing more, and the run is cancelled.
        ui.abandon()
        anchorRead.open()
        assertTrue(hubBVerifying.await(HANG_SECONDS, TimeUnit.SECONDS))
        run.cancel()
        inviterRead.open()

        // What a note save does first (SessionState.adminReaders).
        completes("the next save's seal check") { service.assertSealable("hub-c") }
        completes("the other hub's verification") { other.await() }

        // And the cancelled run does not shut out the next one.
        ui.awaitDroppedTask()
        completes("the next run") { runner.run(listOf("hub-d"), signer) }
        assertTrue("The next run never verified its hub: $requested", chainPath("hub-d") in requested)
    }

    @Test
    fun `a role write abandoned mid-way releases its hub`() {
        val inside = CountDownLatch(1)
        val write = CoroutineScope(ui).launch {
            service.appendIntents("hub-a") {
                inside.countDown()
                awaitCancellation()
            }
        }
        assertTrue(inside.await(HANG_SECONDS, TimeUnit.SECONDS))

        ui.abandon()
        write.cancel()

        completes("the next verification of the hub") { service.load("hub-a") }
    }

    @Test
    fun `a keyring append cancelled while re-verifying after its refusal ends cancelled, not as the refusal`() {
        refuseAppends = true
        // The chain path's first request verifies, its second is the refused append, and
        // its third re-verifies after the refusal.
        val reverify = hold(chainPath("hub-a"), nth = 3)
        val write = background.async {
            service.appendKeyringLinks("hub-a") { _, _ -> buildJsonObject { put("link", buildJsonObject { put("rotate", "members") }) } }
        }
        reverify.awaitArrival()
        write.cancel()
        reverify.open()
        runBlocking { write.join() }
        val ended = write.getCompletionExceptionOrNull()
        assertTrue("the cancelled append ended as $ended", ended is CancellationException)
    }

    // ── A cancelled run stops ──

    private val hubs = listOf("hub-a", "hub-b", "hub-c")
    private val loaded = CopyOnWriteArrayList<String>()
    private val reached = CompletableDeferred<Unit>()

    /** Where a cancelled call waits: signals the test, then suspends until cancellation. */
    private suspend fun stall(): Nothing {
        reached.complete(Unit)
        awaitCancellation()
    }

    private fun runnerChain(): HubChainService {
        val answers = hubs.associateWith { Json.decodeFromString<HubChainVerified>(verified(it)) }
        return mockk {
            every { verified } returns MutableStateFlow(answers)
            coEvery { load(any()) } answers {
                loaded += firstArg<String>()
                HubChainService.Status.Verified(1, "1".repeat(64), 0)
            }
            coEvery { managesRoles(any(), any()) } returns true
            coEvery { vocabulary() } returns HubChainService.Vocabulary("roles:manage", emptyMap())
            coEvery { verifyInviteRecords(any(), any()) } returns emptyList()
        }
    }

    private fun assertCancelledRunStops(chain: HubChainService) = runBlocking {
        val run = background.launch { AdminJobRunner(chain, apiService).run(hubs, signer) }
        completes("reaching the cancellation point") { reached.await() }

        run.cancelAndJoin()

        assertEquals("a cancelled run went on to other hubs", listOf("hub-a"), loaded.toList())
    }

    @Test
    fun `a run cancelled while loading a chain loads no further chain`() {
        val chain = runnerChain()
        coEvery { chain.load(any()) } coAnswers {
            loaded += firstArg<String>()
            stall()
        }
        assertCancelledRunStops(chain)
    }

    @Test
    fun `a run cancelled while asking whether a job applies loads no further chain`() {
        val chain = runnerChain()
        coEvery { chain.managesRoles(any(), any()) } coAnswers { stall() }
        assertCancelledRunStops(chain)
    }

    @Test
    fun `a run cancelled inside a job loads no further chain`() {
        val chain = runnerChain()
        coEvery { chain.vocabulary() } coAnswers { stall() }
        assertCancelledRunStops(chain)
    }

    @Test
    fun `a run cancelled while signing out one erased member signs out no further one`() {
        erased = listOf("e".repeat(64), "f".repeat(64))
        val chain = runnerChain()
        val revokes = CopyOnWriteArrayList<String>()
        coEvery { chain.appendIntents(any(), any()) } coAnswers {
            revokes += firstArg<String>()
            stall()
        }
        runBlocking {
            val run = background.launch { AdminJobRunner(chain, apiService).run(listOf("hub-a"), signer) }
            completes("reaching the cancellation point") { reached.await() }
            run.cancelAndJoin()
        }
        assertEquals("a cancelled run went on to the next erased member", 1, revokes.size)
    }

    @Test
    fun `a cancelled invite check stops rather than judging the records refused`() {
        val checks = CopyOnWriteArrayList<String>()
        coEvery { crypto.hubChainCall(match { "\"verifyInvite\"" in it }) } coAnswers {
            checks += firstArg<String>()
            stall()
        }
        val invite = Json.decodeFromString<SignedHubInvite>(INVITE(inviter))

        runBlocking {
            val check = background.async { service.verifyInviteRecords("hub-a", listOf(invite, invite)) }
            completes("reaching the cancellation point") { reached.await() }
            check.cancelAndJoin()
        }

        assertEquals("a cancelled check went on to the next record", 1, checks.size)
    }

    private companion object {
        const val HANG_SECONDS = 20L

        val INVITE = { inviter: String ->
            val head = """{"seq":1,"hash":"${"1".repeat(64)}"}"""
            """{"anchor":$head,"bundles":[],"hub":"hub-a","inviteCodeHash":"h","inviter":"$inviter",""" +
                """"inviterDevice":"$inviter","inviterUserHead":$head,"sig":"00"}"""
        }

        val PENDING_MEMBERS = { inviter: String ->
            """{"members":[{"bundles":[],"createdAt":"2026-01-01T00:00:00Z","pubkey":"${"e".repeat(64)}",""" +
                """"invites":[${INVITE(inviter)}]}]}"""
        }
    }
}

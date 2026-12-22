package org.llamenos.hotline.hub

import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.spyk
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.int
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
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeystoreService
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * [HubChainService.reload], the hub-keys doorbell's verification (#2961): it answers
 * only with a chain read after it was called, and a cancelled caller stops there.
 *
 * Every chain read is numbered, and the stood-in crate verifies read `n` as head seq
 * `n`, so a [HubChainService.Status.Verified] names the read it came from. Every step
 * is ordered by a latch or a join; [HANG_SECONDS] only bounds a hang.
 *
 * Also what a verification does with a grant ahead of the chain it read (#3247): the
 * stood-in crate adopts a grant of epoch `n` only once the chain it loaded is read `n`
 * or later, as the real one adopts only an epoch on the chain it verified.
 */
class HubChainReloadTest {

    private val hub = "hub-a"
    private val signer = "c".repeat(64)

    /** How many chain reads the server has received. */
    private val reads = AtomicInteger()

    /** Held chain reads by number: the server answers each only once it is released. */
    private val holds = mutableMapOf<Int, Pair<CountDownLatch, CountDownLatch>>()

    /** Hold chain read [nth] at the server; returns (arrived, release). */
    private fun hold(nth: Int) = (CountDownLatch(1) to CountDownLatch(1)).also { synchronized(holds) { holds[nth] = it } }

    /** The epochs of the grants the server serves this user, and how often it was asked. */
    @Volatile
    private var servedEpochs = emptyList<Int>()
    private val grantReads = AtomicInteger()

    /** The chain read the stood-in keyring last loaded, and the epochs it holds. */
    @Volatile
    private var loadedRead = 0
    private val heldEpochs = sortedSetOf<Int>()

    private fun grant(epoch: Int) = """{"group":"g","epoch":$epoch,"rkeyId":"r$epoch","ownerUser":"$signer"}"""

    private lateinit var server: MockWebServer

    @Before
    fun setUp() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty().substringBefore('?')
                val body = when {
                    path.endsWith("/chain") -> {
                        val n = reads.incrementAndGet()
                        synchronized(holds) { holds[n] }?.let { (arrived, release) ->
                            arrived.countDown()
                            check(release.await(HANG_SECONDS, TimeUnit.SECONDS)) { "chain read $n was never released" }
                        }
                        """{"links":[{"hub":"$hub","read":$n}],"hasMore":false}"""
                    }
                    path.endsWith("/sigchain") -> """{"links":[]}"""
                    path.endsWith("/keys/grants") -> {
                        grantReads.incrementAndGet()
                        """{"grants":[${servedEpochs.joinToString(",", transform = ::grant)}]}"""
                    }
                    else -> return MockResponse().setResponseCode(404).setBody("""{"error":"Not Found"}""")
                }
                return MockResponse().setResponseCode(200).setBody(body)
            }
        }
        server.start()
    }

    @After
    fun tearDown() {
        synchronized(holds) { holds.values.forEach { it.second.countDown() } }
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
        ).also { it.client = OkHttpClient() }
    }

    private fun hash(seq: Int) = seq.toString(16).padStart(64, '0')

    private fun verified(seq: Int): String {
        val head = """{"seq":$seq,"hash":"${hash(seq)}"}"""
        val state = """{"bootstrap":1,"bundles":[],"connectors":[],"founder":"$signer","groups":[],""" +
            """"head":$head,"hub":"$hub","members":[],"rotations":[],"userHeads":[]}"""
        return """{"alerts":[],"head":$head,"hub":"$hub","state":$state,"stateHash":"${hash(0)}"}"""
    }

    /** The chain read whose verification the crate answers by throwing [CancellationException]. */
    @Volatile
    private var cancelledRead = 0

    private val crypto = mockk<CryptoService> {
        every { signingPubkeyHex } returns signer
        every { isUnlocked } returns true
        every { unlockedState } returns MutableStateFlow(true)
        coEvery { hubChainCall(any()) } answers {
            val request = Json.parseToJsonElement(firstArg<String>()).jsonObject
            when (val op = request.getValue("op").jsonPrimitive.content) {
                "usersNamed" -> """{"users":[]}"""
                "verify" -> {
                    val read = request.getValue("links").jsonArray[0].jsonObject.getValue("read").jsonPrimitive.int
                    if (read == cancelledRead) throw CancellationException("verification $read was cancelled")
                    verified(read)
                }
                else -> error("unexpected crate op $op")
            }
        }
        coEvery { v2Call(any()) } answers {
            val request = Json.parseToJsonElement(firstArg<String>()).jsonObject
            when (val op = request.getValue("op").jsonPrimitive.content) {
                "loadHub" -> {
                    loadedRead = request.getValue("chain").jsonObject.getValue("links").jsonArray[0].jsonObject.getValue("read").jsonPrimitive.int
                    "{}"
                }
                "adoptGrants" -> {
                    val (known, unknown) = request.getValue("grants").jsonArray
                        .map { it.jsonObject.getValue("epoch").jsonPrimitive.int }.partition { it <= loadedRead }
                    heldEpochs += known
                    """{"alerts":[${unknown.joinToString(",") { """{"hub":"$hub","group":"g","epoch":$it,"code":"unknown_epoch","detail":""}""" }}]}"""
                }
                "heldEpochs" -> """{"held":[${heldEpochs.joinToString(",") { """{"group":"g","epoch":$it}""" }}]}"""
                else -> error("unexpected keyring op $op")
            }
        }
    }

    private val store = InMemoryKeyValueStore()
    private val groupKeys by lazy { GroupKeysService(apiService, crypto, store) }
    private val service by lazy { HubChainService(apiService, crypto, store, groupKeys) }
    private val background = CoroutineScope(Dispatchers.Default)

    private fun <T> bounded(what: String, step: suspend () -> T): T = runBlocking {
        val result = withTimeoutOrNull(TimeUnit.SECONDS.toMillis(HANG_SECONDS)) { withContext(Dispatchers.Default) { step() } }
        checkNotNull(result) { "$what never completed" }
    }

    /**
     * A reload started undispatched and unconfined: it runs until it suspends — waiting
     * on the verification in flight — before this returns.
     */
    private fun waitingReload() =
        CoroutineScope(Dispatchers.Unconfined).async(start = CoroutineStart.UNDISPATCHED) { service.reload(hub) }

    private fun HubChainService.Status.seq(): Int =
        (this as? HubChainService.Status.Verified)?.seq ?: throw AssertionError("not verified: $this")

    @Test
    fun `a reload racing the loads that add and remove in-flight verifications answers only from a chain read after it was called`() {
        bounded("the race") {
            repeat(ROUNDS) { round -> coroutineScope {
                // A verification is in flight and has already read the chain when the
                // reloads arrive: joining it would answer from a read before the call.
                val (arrived, release) = hold(reads.get() + 1)
                val loads = (1..RACERS).map { async { service.load(hub) } }
                withContext(Dispatchers.IO) { check(arrived.await(HANG_SECONDS, TimeUnit.SECONDS)) }
                val reloads = (1..RACERS).map {
                    async {
                        val readsBefore = reads.get()
                        val seq = service.reload(hub).seq()
                        assertTrue(
                            "round $round: a reload called after chain read $readsBefore answered from read $seq",
                            seq > readsBefore,
                        )
                    }
                }
                // More writers, and the held one leaving inFlight, race the reloads' reads.
                val more = (1..RACERS).map { async { service.load(hub) } }
                launch { release.countDown() }
                (loads + reloads + more).awaitAll()
            } }
        }
    }

    @Test
    fun `reload reads the in-flight verifications under the lock their writers take`() {
        val lock = HubChainService::class.java.getDeclaredField("queuesLock").apply { isAccessible = true }.get(service)
        val reloader = Thread { runBlocking { service.reload(hub) } }
        val loader = Thread { runBlocking { service.load(hub) } }
        synchronized(lock) {
            reloader.start()
            loader.start()
            // Each is held at the monitor in its own frame — reload not merely inside the
            // load it goes on to call.
            awaitBlockedIn(reloader, "reload")
            awaitBlockedIn(loader, "load")
        }
        reloader.join(TimeUnit.SECONDS.toMillis(HANG_SECONDS))
        loader.join(TimeUnit.SECONDS.toMillis(HANG_SECONDS))
        assertTrue("a reload or load never finished once the lock was free", !reloader.isAlive && !loader.isAlive)
    }

    /** Returns once [thread] waits for a monitor in [HubChainService]'s method [method]. */
    private fun awaitBlockedIn(thread: Thread, method: String) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(HANG_SECONDS)
        while (true) {
            // The stack is read between two BLOCKED readings: while the test holds the
            // monitor a blocked thread cannot move, so the frame is where it waits.
            val blockedBefore = thread.state == Thread.State.BLOCKED
            val frame = thread.stackTrace.firstOrNull { it.className == HubChainService::class.java.name }
            if (blockedBefore && thread.state == Thread.State.BLOCKED && frame?.methodName == method) return
            check(System.nanoTime() < deadline) { "${thread.name} never waited for queuesLock in $method: ${thread.state} at $frame" }
            Thread.onSpinWait()
        }
    }

    @Test
    fun `a reload waits out the verification in flight and verifies afresh`() {
        val (arrived, release) = hold(1)
        val first = background.async { service.load(hub) }
        check(arrived.await(HANG_SECONDS, TimeUnit.SECONDS))
        val reloaded = waitingReload()
        release.countDown()
        assertEquals(1, bounded("the first verification") { first.await() }.seq())
        assertEquals(2, bounded("the reload") { reloaded.await() }.seq())
    }

    @Test
    fun `a cancelled reload stops and starts no verification of its own`() {
        val spied = spyk(service)
        val (arrived, release) = hold(1)
        val first = background.async { spied.load(hub) }
        check(arrived.await(HANG_SECONDS, TimeUnit.SECONDS))

        // Undispatched and unconfined: it runs until it suspends, waiting on the
        // verification in flight, before launch returns.
        val reload = CoroutineScope(Dispatchers.Unconfined).launch(start = CoroutineStart.UNDISPATCHED) { spied.reload(hub) }
        runBlocking { reload.cancelAndJoin() }
        release.countDown()
        bounded("the verification in flight") { first.await() }

        assertTrue(reload.isCancelled)
        coVerify(exactly = 1) { spied.load(hub) }
        assertEquals(1, reads.get())
    }

    @Test
    fun `a reload whose awaited verification was cancelled is not itself cancelled - it verifies afresh`() {
        cancelledRead = 1
        val (arrived, release) = hold(1)
        val first = background.async { service.load(hub) }
        check(arrived.await(HANG_SECONDS, TimeUnit.SECONDS))
        val reloaded = waitingReload()
        release.countDown()

        bounded("the cancelled verification") { first.join() }
        assertTrue(first.isCancelled)
        assertEquals(2, bounded("the reload") { reloaded.await() }.seq())
    }

    @Test
    fun `a rotation committed between the chain read and the grants read is adopted, not refused`() {
        // Its link is on the chain from read 2: the first chain read missed it.
        servedEpochs = listOf(1, 2)

        assertEquals(2, bounded("the load") { service.load(hub) }.seq())

        assertEquals(emptyList<GroupKeysService.KeyAlert>(), groupKeys.keyAlerts.value[hub])
        assertEquals(listOf(1, 2), groupKeys.heldEpochs.value[hub]?.map { it.epoch })
        // The same grants are judged again: reading them afresh would reopen the window.
        assertEquals(1, grantReads.get())
        assertEquals(2, reads.get())
    }

    @Test
    fun `a grant for an epoch the chain never signed is refused after one fresh read of the chain`() {
        servedEpochs = listOf(1, 99)

        bounded("the load") { service.load(hub) }

        assertEquals(listOf(99 to "unknown_epoch"), groupKeys.keyAlerts.value[hub]?.map { it.epoch to it.code })
        assertEquals(listOf(1), groupKeys.heldEpochs.value[hub]?.map { it.epoch })
        // Bounded: a forged grant buys one more read, never a loop.
        assertEquals(2, reads.get())
        assertEquals(1, grantReads.get())
    }

    private companion object {
        const val HANG_SECONDS = 20L
        const val ROUNDS = 40
        const val RACERS = 4
    }
}

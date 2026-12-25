package org.llamenos.hotline.hub

import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.ScriptedBackend
import org.llamenos.hotline.ScriptedBackend.Answer
import org.llamenos.hotline.crypto.CryptoService
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * A user's chain work is not queued behind background admin-job maintenance (#4074, desktop
 * #4069). Desktop's runner once put every joined hub's chain check into that hub's queue at the
 * same moment, so a user's append waited for all of them (~27 s at 36 hubs). This runner works
 * one hub and one step at a time, and a step enters its hub's queue — a FIFO [kotlinx.coroutines.sync.Mutex]
 * per hub ([HubChainService.serialised]) — only when it is about to run. So the background
 * holds at most one hub's queue, for one item:
 *
 * - a user write in any other hub never waits for maintenance, whatever the hub count;
 * - in the hub the background is on, it waits for that one item, then runs before the
 *   background's next step there (FIFO), and the background still finishes under
 *   continuous user work;
 * - every hub's appends land in strict sequence: no lost head race between the two.
 *
 * The crate is stood in for: what is under test is the order requests reach the server.
 * The server keeps one chain per hub and accepts an append only at head + 1, as the real one.
 */
class AdminJobRunnerUserWorkFirstTest {

    private val signer = "c".repeat(64)
    private val json = Json { ignoreUnknownKeys = true }

    private fun hashAt(hub: String, seq: Int) = "$hub:$seq".hashCode().toUInt().toString(16).padStart(64, '0')

    /** The server's chain per hub, as the "who" of each link, seq 1 (the genesis) first. */
    private val chains = ConcurrentHashMap<String, MutableList<String>>()

    /** Appends the server refused as a lost head race. */
    private val conflicts = AtomicInteger()

    /** A request the server holds until [release] opens: the one item in flight. */
    @Volatile private var holdWhen: ((ScriptedBackend.Sent) -> Boolean)? = null
    private val held = CountDownLatch(1)
    private val release = CountDownLatch(1)

    /** Set when the held request gave up waiting for [release]: the test, not the latch, let it go. */
    private val holdExpired = AtomicBoolean(false)

    /** Server time per request: the held item is then reached through real work, not an instant stub. */
    @Volatile private var latencyMs = 0L

    private fun hubOf(path: String) = path.removePrefix("/api/hubs/").substringBefore('/')

    private val backend = ScriptedBackend { sent ->
        if (latencyMs > 0) Thread.sleep(latencyMs)
        holdWhen?.let { matches ->
            if (matches(sent)) {
                holdWhen = null
                held.countDown()
                if (!release.await(HANG_S, TimeUnit.SECONDS)) holdExpired.set(true)
            }
        }
        val chainPath = sent.path.startsWith("/api/hubs/") && sent.path.endsWith("/chain")
        when {
            chainPath && sent.method == "POST" -> append(hubOf(sent.path), sent.body)
            chainPath -> {
                val hub = hubOf(sent.path)
                val links = chain(hub).mapIndexed { i, who -> """{"hub":"$hub","seq":${i + 1},"who":"$who"}""" }
                Answer(200, """{"links":[${links.joinToString(",")}],"hasMore":false}""")
            }
            else -> Answer(200, """{"links":[]}""")
        }
    }

    private fun chain(hub: String): MutableList<String> = chains.getOrPut(hub) { mutableListOf("genesis") }

    private fun append(hub: String, body: String): Answer {
        val link = Json.parseToJsonElement(body).jsonObject.getValue("link").jsonObject
        val seq = link.getValue("seq").jsonPrimitive.content.toInt()
        val links = chain(hub)
        synchronized(links) {
            if (seq != links.size + 1) {
                conflicts.incrementAndGet()
                val head = """{"seq":${links.size},"hash":"${hashAt(hub, links.size)}"}"""
                return Answer(409, """{"error":"The hub chain head moved","code":"chain_head_moved","head":$head}""")
            }
            links += link.getValue("who").jsonPrimitive.content
            return Answer(201, """{"head":{"seq":$seq,"hash":"${hashAt(hub, seq)}"}}""")
        }
    }

    private val crypto = mockk<CryptoService> {
        every { signingPubkeyHex } returns signer
        every { isUnlocked } returns true
        every { unlockedState } returns MutableStateFlow(true)
        coEvery { v2Call(any()) } answers {
            when (val op = Json.parseToJsonElement(firstArg<String>()).jsonObject.getValue("op").jsonPrimitive.content) {
                "loadHub" -> "{}"
                "adoptGrants" -> """{"alerts":[]}"""
                "heldEpochs" -> """{"held":[]}"""
                else -> error("unexpected keyring op $op")
            }
        }
        coEvery { hubChainCall(any()) } answers {
            val request = Json.parseToJsonElement(firstArg<String>()).jsonObject
            when (val op = request.getValue("op").jsonPrimitive.content) {
                "usersNamed" -> """{"users":[]}"""
                "verifySigchain" -> """{"activeDevicePubkeys":["$signer"],"headSeq":1,"headHash":"${"0".repeat(64)}"}"""
                "verify" -> verified(request)
                else -> error("unexpected crate op $op")
            }
        }
        coEvery { signHubIntent(any()) } answers {
            val request = Json.parseToJsonElement(firstArg<String>()).jsonObject
            val hub = request.getValue("hub").jsonPrimitive.content
            val who = request.getValue("intent").jsonObject.getValue("who").jsonPrimitive.content
            val seq = request.getValue("prev").jsonObject.getValue("seq").jsonPrimitive.content.toInt() + 1
            """{"link":{"hub":"$hub","seq":$seq,"who":"$who","entryHash":"${hashAt(hub, seq)}"},"head":{"seq":$seq,"hash":"${hashAt(hub, seq)}"}}"""
        }
    }

    /** The stand-in crate "verifies" whatever chain it is handed: its hub, at its length. */
    private fun verified(request: JsonObject): String {
        val links = request.getValue("links").jsonArray
        val hub = links.first().jsonObject.getValue("hub").jsonPrimitive.content
        val head = """{"seq":${links.size},"hash":"${hashAt(hub, links.size)}"}"""
        val state = """{"bootstrap":0,"bundles":[],"connectors":[],"founder":"$signer","groups":[],""" +
            """"head":$head,"hub":"$hub","members":[],"rotations":[],"userHeads":[]}"""
        return """{"alerts":[],"head":$head,"hub":"$hub","state":$state,"stateHash":"${"0".repeat(64)}"}"""
    }

    private val store = InMemoryKeyValueStore()
    private val service = HubChainService(backend.apiService, crypto, store, GroupKeysService(backend.apiService, crypto, store))

    private fun intent(who: String) = buildJsonObject { put("type", "bundlePolicy"); put("who", who) }

    /** Background maintenance as a real job runs it: one append per hub, through the hub's queue. */
    private val topUp = AdminJobRunner.Job(
        id = "top-up",
        applies = { _, _, _ -> true },
        run = { hubChain, _, hubId, _, _ -> hubChain.appendIntents(hubId) { listOf(intent(BACKGROUND)) } },
    )
    private val runner = AdminJobRunner(service, backend.apiService, listOf(topUp))

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    @After
    fun tearDown() {
        release.countDown()
        scope.cancel()
    }

    private fun hubs(n: Int) = (0 until n).map { "hub-$it" }

    private fun chainReads(hub: String) = synchronized(backend.sent) {
        backend.sent.count { it.method == "GET" && it.path == "/api/hubs/$hub/chain" }
    }

    private fun userWrite(hub: String, who: String = USER) = runBlocking { service.appendIntents(hub) { listOf(intent(who)) } }

    @Test
    fun `at 52 hubs a user's write in another hub runs while the background's one item is still in flight`() {
        val hubs = hubs(52)
        holdWhen = { it.method == "GET" && it.path == "/api/hubs/hub-0/chain" }
        val run = scope.async { runner.run(hubs, signer) }
        assertTrue("the background's first chain check reached the server", held.await(HANG_S, TimeUnit.SECONDS))

        // Returns only once the write is done. The item is still held, so the write did not
        // wait for it: that is the order, with no clock in it.
        userWrite("hub-51")

        assertFalse("the user's write was still waiting when the held item gave up", holdExpired.get())
        assertEquals("the user's link landed", listOf("genesis", USER), chain("hub-51").toList())
        assertEquals("the background's first item is still held", 1L, release.count)
        assertEquals("the background read hub-0 once, and is still there", 1, chainReads("hub-0"))
        assertTrue("the background checked no other hub first", hubs.drop(1).dropLast(1).all { chainReads(it) == 0 })

        release.countDown()
        runBlocking { withTimeout(HANG_S * 1000) { run.await() } }
        // Every hub was still checked and topped up, the user's hub after the user's link.
        for (hub in hubs) {
            val expected = if (hub == "hub-51") listOf("genesis", USER, BACKGROUND) else listOf("genesis", BACKGROUND)
            assertEquals(hub, expected, chain(hub).toList())
        }
        assertEquals("no append lost a head race", 0, conflicts.get())
    }

    @Test
    fun `at 52 hubs with server latency a user's write in another hub lands before the background's in-flight item is released`() {
        latencyMs = LATENCY_MS
        val hubs = hubs(52)
        // The background reaches hub-10 through ten hubs of real, slow work, then its read there is held.
        holdWhen = { it.method == "GET" && it.path == "/api/hubs/hub-10/chain" }
        val run = scope.async { runner.run(hubs, signer) }
        assertTrue("the background reached hub-10", held.await(HANG_S, TimeUnit.SECONDS))

        // The write pays the server's latency itself, and completes while the item is still held.
        userWrite("hub-51")

        assertFalse("the user's write was still waiting when the held item gave up", holdExpired.get())
        assertEquals("the background's item is still held", 1L, release.count)
        assertEquals("the user's link landed", listOf("genesis", USER), chain("hub-51").toList())
        assertTrue("the hubs before hub-10 were maintained", hubs.take(10).all { BACKGROUND in chain(it) })
        assertTrue("the background checked no hub past hub-10", hubs.drop(11).dropLast(1).all { chainReads(it) == 0 })

        release.countDown()
        runBlocking { withTimeout(HANG_S * 1000) { run.await() } }
        assertTrue("every hub was topped up", hubs.all { BACKGROUND in chain(it) })
        assertEquals("the user's hub keeps its link ahead of the background's", listOf("genesis", USER, BACKGROUND), chain("hub-51").toList())
        assertEquals("no append lost a head race", 0, conflicts.get())
    }

    @Test
    fun `in the background's hub a user's write queues behind the one item in flight and lands next, in sequence`() {
        val hubs = hubs(8)
        holdWhen = { it.method == "POST" && it.path == "/api/hubs/hub-5/chain" && BACKGROUND in it.body }
        val run = scope.async { runner.run(hubs, signer) }
        assertTrue(held.await(HANG_S, TimeUnit.SECONDS))

        val user = scope.async { service.appendIntents("hub-5") { listOf(intent(USER)) } }
        // What must NOT happen can only be watched for a while. This window can only give a
        // false pass, never a false failure: a slow runner delays a write that wrongly ran beside
        // the item past the window, but it can never make a correctly queued write finish inside
        // it. The order and conflict assertions below catch a write that did run beside it.
        val early = runBlocking { withTimeoutOrNull(QUEUED_MS) { user.await() } }
        assertNull("the user's write ran beside the background's item in the same hub", early)
        assertEquals("nothing of the user's reached hub-5 while the item was held", listOf("genesis"), chain("hub-5").toList())

        release.countDown()
        runBlocking { withTimeout(HANG_S * 1000) { user.await(); run.await() } }
        assertEquals("seq 2 the background's, seq 3 the user's", listOf("genesis", BACKGROUND, USER), chain("hub-5").toList())
        assertEquals("the user's write decided on the head the background left: no lost race", 0, conflicts.get())
        // The hubs after it were still maintained, after the user's write.
        assertTrue(hubs.all { BACKGROUND in chain(it) })
    }

    @Test
    fun `maintenance still finishes while the user never stops writing, and every hub's appends stay in sequence`() {
        val hubs = hubs(6)
        val acting = AtomicBoolean(true)
        val userWrites = ConcurrentHashMap<String, AtomicInteger>()
        // Two appends always outstanding, in hubs the background also maintains.
        val users = listOf("hub-1", "hub-4").map { hub ->
            scope.launch {
                while (acting.get()) {
                    service.appendIntents(hub) { listOf(intent(USER)) }
                    userWrites.getOrPut(hub) { AtomicInteger() }.incrementAndGet()
                }
            }
        }
        // Let the user's writes get going first, so every background step in those hubs meets them.
        runBlocking { withTimeout(HANG_S * 1000) { while (userWrites.size < 2) kotlinx.coroutines.delay(1) } }

        runBlocking { withTimeout(HANG_S * 1000) { runner.run(hubs, signer) } }

        assertTrue("the user was still acting when maintenance finished", acting.get())
        acting.set(false)
        runBlocking { withTimeout(HANG_S * 1000) { users.forEach { it.join() } } }
        for (hub in hubs) {
            assertEquals("$hub was topped up once", 1, chain(hub).count { it == BACKGROUND })
        }
        assertTrue(userWrites.values.all { it.get() > 0 })
        // The server accepts only head + 1: every append landed at the next seq, none lost a race.
        assertEquals(0, conflicts.get())
    }

    private companion object {
        const val USER = "user"
        const val BACKGROUND = "background"

        /** Per request, in the measured run. */
        const val LATENCY_MS = 10L

        /** How long the queued user write is watched NOT finishing while the item is held. */
        const val QUEUED_MS = 300L

        /** A ceiling for a hang to fail on, not a wait. */
        const val HANG_S = 30L
    }
}

package org.llamenos.hotline.hub

import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.ScriptedBackend
import org.llamenos.hotline.ScriptedBackend.Answer
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.protocol.ChainHead
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Hubs verify in parallel: the per-hub queue serialises ONE hub, so two hubs' verdicts reach
 * the service's per-hub maps at the same moment (#3696). A read-modify-write of those maps
 * (`value = value + …`) loses an update, and a hub's fresh `Fork` can then be missing from
 * [HubChainService.statuses] — or restored to an older `Verified` — while sealing carries on.
 *
 * The crate is stood in for. Every verification waits at a start line so the hubs finish
 * together; [START_LINE_SECONDS] only bounds that wait on a machine with fewer threads than hubs.
 */
class HubChainConcurrentVerdictsTest {

    private val signer = "c".repeat(64)
    private val hash0 = "0".repeat(64)
    private val forkedHub = "hub-fork"
    private val hubs = (1..HUBS).map { "hub-$it" }

    private fun link(hub: String): JsonObject = buildJsonObject {
        put("hub", hub)
        put("seq", 1)
        put("signerUser", signer)
        put("signerUserHead", buildJsonObject { put("seq", 1); put("hash", hash0) })
        put("entryHash", hash0)
    }

    private fun verified(hub: String): String {
        val head = """{"seq":1,"hash":"$hash0"}"""
        val state = """{"bootstrap":0,"bundles":[],"connectors":[],"founder":"$signer","groups":[],""" +
            """"head":$head,"hub":"$hub","members":[],"rotations":[],"userHeads":[]}"""
        return """{"alerts":[],"head":$head,"hub":"$hub","state":$state,"stateHash":"$hash0"}"""
    }

    /** One service per round, every hub's verification released from the same start line. */
    private fun round(): Pair<HubChainService, List<HubChainService.Status>> {
        val startLine = CountDownLatch(HUBS)
        val backend = ScriptedBackend { sent ->
            val hub = sent.path.removePrefix("/api/hubs/").removeSuffix("/chain")
            when {
                sent.path.startsWith("/api/hubs/") && sent.path.endsWith("/chain") ->
                    // The forked hub's server serves no chain: this device verified one before.
                    Answer(200, """{"links":${if (hub == forkedHub) JsonArray(emptyList()) else JsonArray(listOf(link(hub)))},"hasMore":false}""")
                else -> Answer(200, """{"links":[]}""")
            }
        }
        val crypto = mockk<CryptoService> {
            every { signingPubkeyHex } returns signer
            every { isUnlocked } returns true
            every { unlockedState } returns MutableStateFlow(true)
            coEvery { v2Call(any()) } answers {
                when (Json.parseToJsonElement(firstArg<String>()).jsonObject.getValue("op").jsonPrimitive.content) {
                    "loadHub" -> "{}"
                    "adoptGrants" -> """{"alerts":[]}"""
                    "heldEpochs" -> """{"held":[]}"""
                    else -> error("unexpected keyring op")
                }
            }
            coEvery { hubChainCall(any()) } answers {
                val req = Json.parseToJsonElement(firstArg<String>()).jsonObject
                when (req.getValue("op").jsonPrimitive.content) {
                    "usersNamed" -> """{"users":[]}"""
                    "verify" -> {
                        startLine.countDown()
                        startLine.await(START_LINE_SECONDS, TimeUnit.SECONDS)
                        verified(req.getValue("links").jsonArray.first().jsonObject.getValue("hub").jsonPrimitive.content)
                    }
                    else -> error("unexpected crate op")
                }
            }
        }
        val store = InMemoryKeyValueStore()
        val service = HubChainService(backend.apiService, crypto, store, GroupKeysService(backend.apiService, crypto, store))
        service.advanceAnchor(forkedHub, ChainHead(seq = 1, hash = hash0))
        val statuses = runBlocking(Dispatchers.Default) {
            (hubs + forkedHub).map { hub -> async { service.load(hub) } }.awaitAll()
        }
        return service to statuses
    }

    @Test
    fun `a Fork recorded while other hubs verify is never lost`() {
        repeat(ROUNDS) { n ->
            val (service, returned) = round()
            assertTrue("round $n: the forked hub's own answer is a Fork", returned.last() is HubChainService.Status.Fork)
            val statuses = service.statuses.value
            assertTrue("round $n: the Fork is kept, was ${statuses[forkedHub]}", statuses[forkedHub] is HubChainService.Status.Fork)
            assertEquals("round $n: every hub's verdict is kept", HUBS + 1, statuses.size)
            hubs.forEach { assertTrue("round $n: $it is Verified", statuses[it] is HubChainService.Status.Verified) }
            assertEquals("round $n: every verified hub is kept", hubs.toSet(), service.verified.value.keys)
        }
    }

    private companion object {
        const val HUBS = 6
        const val ROUNDS = 150
        const val START_LINE_SECONDS = 2L
    }
}

package org.llamenos.hotline.hub

import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.ScriptedBackend
import org.llamenos.hotline.ScriptedBackend.Answer
import org.llamenos.hotline.crypto.CryptoException
import org.llamenos.hotline.crypto.CryptoService

/**
 * A server restored from a backup is BEHIND this device, not forked (#3717, wire spec §5.7
 * "Server behind"): the device keeps the chain it verified, proves the served chain a strict
 * prefix of it, and re-submits what the server lost. Anything else stays a fork.
 *
 * The crate is stood in for, answering as it does — the boundary itself is pinned in the crate
 * (`hub_chain::verify_hub_behind`) and over the real binding in the worker's hub-chain-restore
 * suite. Under test is what this service does with those answers: what it holds, what it records,
 * what it sends, and whether it seals.
 */
class HubChainRestoreTest {

    private val signer = "c".repeat(64)
    private val hub = "hub-a"
    private val chainPath = "/api/hubs/$hub/chain"

    private fun hash(seq: Int, history: Int = 0) = (seq + history * 1000).toString().padStart(64, '0')

    private fun link(seq: Int, history: Int = 0): JsonObject = buildJsonObject {
        put("hub", hub)
        put("seq", seq)
        // A rewritten link extends the same parent as the original at its seq.
        if (seq > 1) put("prevHash", hash(seq - 1))
        put("entryHash", hash(seq, history))
    }

    /** The server's stored chain. Appends extend it only at head + 1, as the server's compare-and-set does. */
    private val server = mutableListOf<JsonObject>()

    private val backend = ScriptedBackend { sent ->
        when {
            sent.method == "POST" && sent.path == chainPath -> {
                val l = Json.parseToJsonElement(sent.body).jsonObject.getValue("link").jsonObject
                if (l.seq() != server.size + 1) {
                    Answer(409, """{"error":"The hub chain head moved","code":"chain_head_moved","head":null}""")
                } else {
                    server += l
                    Answer(201, """{"head":{"seq":${l.seq()},"hash":"${l.hash()}"}}""")
                }
            }
            sent.path == chainPath -> Answer(200, """{"links":${JsonArray(server)},"hasMore":false}""")
            else -> Answer(200, """{"links":[]}""")
        }
    }

    private fun JsonElement.seq() = jsonObject.getValue("seq").jsonPrimitive.int
    private fun JsonElement.hash() = jsonObject.getValue("entryHash").jsonPrimitive.content

    private fun fork(detail: String) = CryptoException("Hub chain operation failed", RuntimeException("hub chain rejected (chain_fork): $detail"))

    private val crypto = mockk<CryptoService> {
        every { signingPubkeyHex } returns signer
        every { isUnlocked } returns true
        every { unlockedState } returns MutableStateFlow(true)
        // The keyring every verification loads (#2961), holding nothing.
        coEvery { v2Call(any()) } answers {
            when (val op = Json.parseToJsonElement(firstArg<String>()).jsonObject.getValue("op").jsonPrimitive.content) {
                "loadHub" -> "{}"
                "adoptGrants" -> """{"alerts":[]}"""
                "heldEpochs" -> """{"held":[]}"""
                else -> error("unexpected keyring op $op")
            }
        }
        coEvery { hubChainCall(any()) } answers {
            val req = Json.parseToJsonElement(firstArg<String>()).jsonObject
            when (val op = req.getValue("op").jsonPrimitive.content) {
                "usersNamed" -> """{"users":[]}"""
                "verify" -> {
                    val links = req.getValue("links").jsonArray
                    val anchor = req["anchor"]?.jsonObject
                    if (anchor != null) {
                        val at = links.getOrNull(anchor.getValue("seq").jsonPrimitive.int - 1)
                        if (at == null || at.hash() != anchor.getValue("hash").jsonPrimitive.content) throw fork("no trusted head")
                    }
                    verified(links.last().seq(), links.last().hash())
                }
                "verifyBehind" -> {
                    val links = req.getValue("links").jsonArray
                    val held = req.getValue("held").jsonArray
                    val anchor = req.getValue("anchor").jsonObject
                    val anchorSeq = anchor.getValue("seq").jsonPrimitive.int
                    if (links.isEmpty() || links.size >= anchorSeq) throw fork("not below the anchor")
                    if (held.getOrNull(anchorSeq - 1)?.hash() != anchor.getValue("hash").jsonPrimitive.content || held.size <= links.size) {
                        throw fork("the held chain does not reach the anchor")
                    }
                    links.forEachIndexed { i, l -> if (l.hash() != held[i].hash()) throw fork("a different link at seq ${i + 1}") }
                    """{"servedHead":{"seq":${links.last().seq()},"hash":"${links.last().hash()}"},""" +
                        """"resubmit":${JsonArray(held.drop(links.size))},"verified":${verified(held.last().seq(), held.last().hash())}}"""
                }
                else -> error("unexpected crate op $op")
            }
        }
    }

    private fun verified(seq: Int, hash: String): String {
        val head = """{"seq":$seq,"hash":"$hash"}"""
        val state = """{"bootstrap":0,"bundles":[],"connectors":[],"founder":"$signer","groups":[],""" +
            """"head":$head,"hub":"$hub","members":[],"rotations":[],"userHeads":[]}"""
        return """{"alerts":[],"head":$head,"hub":"$hub","state":$state,"stateHash":"${hash(0)}"}"""
    }

    private val store = InMemoryKeyValueStore()
    private val service = HubChainService(backend.apiService, crypto, store, GroupKeysService(backend.apiService, crypto, store))

    /** This device verifies the first [n] links of the hub's chain (so it holds them and anchors the last). */
    private suspend fun deviceVerified(n: Int): List<JsonObject> {
        val chain = (1..n).map { link(it) }
        server.clear()
        server += chain
        assertTrue(service.load(hub) is HubChainService.Status.Verified)
        return chain
    }

    private suspend fun sealable(): Boolean =
        try {
            service.assertSealable(hub)
            true
        } catch (e: HubChainService.SealingStoppedException) {
            false
        }

    private fun postedSeqs() = backend.posts(chainPath).map { Json.parseToJsonElement(it.body).jsonObject.getValue("link").seq() }

    @Test
    fun `a restored server is behind, sealing waits, and re-submitting the lost links resumes it`() = runTest {
        val chain = deviceVerified(5)
        // The server is restored to its backup, taken at seq 3.
        server.clear()
        server += chain.take(3)

        val status = service.load(hub)
        assertEquals(HubChainService.Status.Behind(3, chain.drop(3)), status)
        assertTrue("sealing waits while the server is behind", !sealable())

        val after = service.resubmitHeldLinks(hub)
        assertTrue(after is HubChainService.Status.Verified)
        assertEquals("exactly the lost links, in order", listOf(4, 5), postedSeqs())
        assertEquals(chain, server)
        assertTrue(sealable())
    }

    @Test
    fun `a device that was behind seals again once another device re-submitted the links`() = runTest {
        val chain = deviceVerified(4)
        server.clear()
        server += chain.take(2)
        assertTrue(service.load(hub) is HubChainService.Status.Behind)
        assertTrue(!sealable())
        // Another member's device puts the links back; this one re-checks at its next seal.
        server.clear()
        server += chain
        assertTrue(sealable())
        assertEquals(emptyList<Int>(), postedSeqs())
    }

    @Test
    fun `a different link at an anchored seq is still a fork, and nothing is re-submitted`() = runTest {
        val chain = deviceVerified(4)
        // As long as the anchor, with another link at the anchored seq 4.
        server.clear()
        server += chain.take(3) + link(4, history = 1)
        assertTrue(service.load(hub) is HubChainService.Status.Fork)
        // Shorter than the anchor, with a different link at seq 3: a rewrite, not a restore.
        server.clear()
        server += chain.take(2) + link(3, history = 1)
        val status = service.load(hub)
        assertTrue("$status", status is HubChainService.Status.Fork)
        assertTrue(service.resubmitHeldLinks(hub) is HubChainService.Status.Fork)
        assertEquals(emptyList<Int>(), postedSeqs())
        assertTrue(!sealable())
    }

    @Test
    fun `a device with no links newer than the restored head follows the restored chain`() = runTest {
        val chain = deviceVerified(2)
        // Restored to a backup at seq 3; this device last saw seq 2.
        server += link(3)
        val status = service.load(hub)
        assertTrue("$status", status is HubChainService.Status.Verified)
        assertEquals(3, (status as HubChainService.Status.Verified).seq)
        assertTrue(sealable())
        assertEquals(chain.size + 1, server.size)
    }

    @Test
    fun `a device that holds only an anchor cannot prove a restore, so it is a fork`() = runTest {
        service.trustInviteAnchor(org.llamenos.protocol.InviteAnchor(hash = hash(4), hub = hub, seq = 4))
        server += listOf(link(1), link(2))
        val status = service.load(hub)
        if (status !is HubChainService.Status.Fork) fail("expected a fork, got $status")
    }
}

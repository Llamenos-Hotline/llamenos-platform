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
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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

    /** The user-chain head each hub link pins, by the link's seq (#3729); others are signed by [signer] at seq 1. */
    private val pins = mutableMapOf<Int, Pair<String, Int>>()

    /** The user chain the server stores per user; absent means the server serves none. */
    private val userChains = mutableMapOf<String, List<JsonObject>>()

    /** A user-chain link as the server serves it (`GET /users/:pubkey/sigchain`). */
    private fun userLink(user: String, seq: Int, hash: String = "$user-$seq"): JsonObject = buildJsonObject {
        put("seqNo", seq)
        put("signerPubkey", user)
        put("hash", hash)
    }

    private fun JsonElement.userHash() = jsonObject.getValue("hash").jsonPrimitive.content

    private fun userChain(user: String, n: Int) = (1..n).map { userLink(user, it) }

    private fun link(seq: Int, history: Int = 0): JsonObject = buildJsonObject {
        put("hub", hub)
        put("seq", seq)
        val pin = pins[seq]
        put("signerUser", pin?.first ?: signer)
        put("signerUserHead", buildJsonObject { put("seq", pin?.second ?: 1); put("hash", hash(0)) })
        // A rewritten link extends the same parent as the original at its seq.
        if (seq > 1) put("prevHash", hash(seq - 1))
        put("entryHash", hash(seq, history))
    }

    /** The server's stored chain. Appends extend it only at head + 1, as the server's compare-and-set does. */
    private val server = mutableListOf<JsonObject>()

    /** The restore hold the server reports on its chain read (#3729 rule 7), as ISO 8601; null when not held. */
    private var restoreHoldUntil: String? = null

    /** A server that answers an append 201 without keeping the link. */
    private var dropsAppends = false

    /** A server that refuses to take a user-chain link from this device (403). */
    private var refusesUserReplays = false

    private val backend = ScriptedBackend { sent ->
        when {
            sent.method == "POST" && sent.path == chainPath -> {
                val l = Json.parseToJsonElement(sent.body).jsonObject.getValue("link").jsonObject
                if (dropsAppends) {
                    // Accepted, and not kept.
                    Answer(201, """{"head":{"seq":${l.seq()},"hash":"${l.hash()}"}}""")
                } else if (l.seq() != server.size + 1) {
                    Answer(409, """{"error":"The hub chain head moved","code":"chain_head_moved","head":null}""")
                } else {
                    server += l
                    Answer(201, """{"head":{"seq":${l.seq()},"hash":"${l.hash()}"}}""")
                }
            }
            sent.path == chainPath -> Answer(
                200,
                """{"links":${JsonArray(server)},"hasMore":false${restoreHoldUntil?.let { ""","restoreHoldUntil":"$it"""" } ?: ""}}""",
            )
            sent.method == "POST" && sent.path.startsWith("/api/users/") && sent.path.endsWith("/sigchain") -> {
                val user = sent.path.removePrefix("/api/users/").removeSuffix("/sigchain")
                val b = Json.parseToJsonElement(sent.body).jsonObject
                val seq = b.getValue("seqNo").jsonPrimitive.int
                val have = userChains[user] ?: emptyList()
                val hash = b.getValue("hash").jsonPrimitive.content
                when {
                    refusesUserReplays -> Answer(403, """{"error":"Forbidden"}""")
                    seq != have.size + 1 -> Answer(409, """{"error":"Sigchain head moved"}""")
                    else -> {
                        userChains[user] = have + userLink(user, seq, hash)
                        Answer(
                            201,
                            """{"createdAt":"t","hash":"$hash","id":"$user-$seq","linkType":"device_remove","payload":{},"seqNo":$seq,""" +
                                """"signature":"s","signerDeviceId":"d","signerPubkey":"$user","timestamp":"t","userPubkey":"$user"}""",
                        )
                    }
                }
            }
            sent.path.startsWith("/api/users/") && sent.path.endsWith("/sigchain") -> {
                val user = sent.path.removePrefix("/api/users/").removeSuffix("/sigchain")
                Answer(200, """{"links":${JsonArray(userChains[user] ?: emptyList())}}""")
            }
            else -> Answer(200, """{"links":[]}""")
        }
    }

    private fun JsonElement.seq() = jsonObject.getValue("seq").jsonPrimitive.int
    private fun JsonElement.hash() = jsonObject.getValue("entryHash").jsonPrimitive.content

    private fun fork(detail: String) = CryptoException("Hub chain operation failed", RuntimeException("hub chain rejected (chain_fork): $detail"))
    private fun rejected(code: String, detail: String) = CryptoException("Hub chain operation failed", RuntimeException("hub chain rejected ($code): $detail"))

    /** As the crate checks each link's pinned signer head against the supplied user chains. */
    private fun checkPins(links: JsonArray, supplied: JsonArray?) {
        for (l in links) {
            val pin = pins[l.seq()] ?: continue
            val chain = supplied?.firstOrNull { it.jsonArray.firstOrNull()?.jsonObject?.get("signerPubkey")?.jsonPrimitive?.content == pin.first }
                ?: throw rejected("chain_user_unknown", "no user chain was supplied for ${pin.first}")
            if (chain.jsonArray.size < pin.second) throw rejected("chain_user_head", "${pin.first}'s user chain has no link at seq ${pin.second}")
        }
    }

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
                "usersNamed" -> {
                    val users = req.getValue("links").jsonArray.mapNotNull { pins[it.seq()]?.first }.distinct()
                    """{"users":${JsonArray(users.map { JsonPrimitive(it) })}}"""
                }
                // As the crate's `sigchainAppendBody`: the held link's own fields, unchanged.
                "sigchainAppendBody" -> {
                    val l = req.getValue("link").jsonObject
                    buildJsonObject {
                        put("body", buildJsonObject {
                            put("seqNo", l.getValue("seqNo"))
                            put("linkType", "device_remove")
                            put("payload", buildJsonObject {})
                            put("signature", "s")
                            put("hash", l.getValue("hash"))
                            put("signerDeviceId", "d")
                            put("signerPubkey", l.getValue("signerPubkey"))
                            put("timestamp", "t")
                        })
                    }.toString()
                }
                "verifySigchain" -> {
                    val chain = req.getValue("links").jsonArray
                    if (chain.any { it.jsonObject["hash"]?.jsonPrimitive?.content == "forged" }) throw rejected("sigchain_bad_signature", "a link does not verify")
                    val last = chain.last().jsonObject
                    """{"userPubkey":"${last.getValue("signerPubkey").jsonPrimitive.content}","activeDevicePubkeys":["$signer"],""" +
                        """"headSeq":${chain.size},"headHash":"${last.userHash()}"}"""
                }
                "verify" -> {
                    val links = req.getValue("links").jsonArray
                    val anchor = req["anchor"]?.jsonObject
                    if (anchor != null) {
                        val at = links.getOrNull(anchor.getValue("seq").jsonPrimitive.int - 1)
                        if (at == null || at.hash() != anchor.getValue("hash").jsonPrimitive.content) throw fork("no trusted head")
                    }
                    checkPins(links, req["userChains"]?.jsonArray)
                    verified(links.last().seq(), links.last().hash())
                }
                "verifyBehind" -> {
                    val links = req.getValue("links").jsonArray
                    val held = req.getValue("held").jsonArray
                    val anchor = req.getValue("anchor").jsonObject
                    val anchorSeq = anchor.getValue("seq").jsonPrimitive.int
                    if (links.isEmpty() || links.size >= anchorSeq) throw fork("not below the anchor")
                    checkPins(held, req["userChains"]?.jsonArray)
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
    fun `a server that accepts the re-submitted links without keeping them stalls, with guidance`() = runTest {
        val chain = deviceVerified(5)
        server.clear()
        server += chain.take(3)
        dropsAppends = true

        val stalled = try {
            service.resubmitHeldLinks(hub)
            null
        } catch (e: HubChainService.ResubmitStalledException) {
            e
        }

        assertEquals(hub, stalled?.hubId)
        assertEquals(3, stalled?.servedSeq)
        assertEquals(5, stalled?.heldSeq)
        assertEquals(
            "The server for hub $hub accepted this device's re-submitted authority-chain links 3 times " +
                "but still serves a chain ending at seq 3, behind this device's seq 5. " +
                "It is not keeping the links it accepts: ask the server operator to check the server and its database.",
            stalled?.message,
        )
        // Bounded: three rounds of the two lost links, and no more.
        assertEquals(listOf(4, 5, 4, 5, 4, 5), postedSeqs())
        assertEquals(chain.take(3), server)
        assertTrue("sealing still waits", !sealable())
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
    // ── The user chains a restore lost (#3729) ──

    private val member = "b".repeat(64)
    private val newcomer = "d".repeat(64)

    private fun heldUserChain(user: String): List<String>? {
        val held = Json.parseToJsonElement(store.retrieve(HubChainService.KEY_HELD_PREFIX + hub)!!).jsonObject
        return held["userChains"]?.jsonArray
            ?.firstOrNull { it.jsonArray.first().jsonObject.getValue("signerPubkey").jsonPrimitive.content == user }
            ?.jsonArray?.map { it.userHash() }
    }

    @Test
    fun `a lost device add that a lost hub link pins is proved behind from the held user chain, never a fork`() = runTest {
        userChains[member] = userChain(member, 3)
        pins[4] = member to 3
        val chain = deviceVerified(5)
        // The restore: the hub chain AND the member's user chain are from the backup.
        server.clear()
        server += chain.take(3)
        userChains[member] = userChain(member, 2)

        assertEquals(HubChainService.Status.Behind(3, chain.drop(3)), service.load(hub))
        assertTrue(service.resubmitHeldLinks(hub) is HubChainService.Status.Verified)
        assertEquals(listOf(4, 5), postedSeqs())
        // The member's device may be gone: this device put their lost link back first,
        // as a replay, before the hub link that pins it — and every hub link went up as one.
        assertEquals(
            listOf("user $member 3 (replay)", "hub 4 (replay)", "hub 5 (replay)"),
            backend.sent.filter { it.method == "POST" }.map { p ->
                val b = Json.parseToJsonElement(p.body).jsonObject
                val replay = if (b["replay"]?.jsonPrimitive?.content == "true") " (replay)" else ""
                if (p.path == chainPath) "hub ${b.getValue("link").seq()}$replay" else "user $member ${b.getValue("seqNo").jsonPrimitive.int}$replay"
            },
        )
        assertEquals(userChain(member, 3), userChains[member])
    }

    @Test
    fun `a user chain served short of the held one goes back on every verification, and a refused replay leaves the hub verified`() = runTest {
        // The member's third link (a device removal) is pinned by no hub link; a restore
        // lost it while every hub link survived.
        userChains[member] = userChain(member, 3)
        pins[2] = member to 2
        deviceVerified(3)
        userChains[member] = userChain(member, 2)
        refusesUserReplays = true

        assertTrue(service.load(hub) is HubChainService.Status.Verified)
        assertTrue(service.reload(hub) is HubChainService.Status.Verified)
        assertEquals("tried on each verification", 2, backend.posts("/api/users/$member/sigchain").size)

        refusesUserReplays = false
        assertTrue(service.reload(hub) is HubChainService.Status.Verified)
        assertEquals(userChain(member, 3), userChains[member])
        service.reload(hub)
        assertEquals("nothing left to replay", 3, backend.posts("/api/users/$member/sigchain").size)
    }

    @Test
    fun `a lost device removal is held, so a truncated user chain is not believed and the restore is behind`() = runTest {
        // The member's chain ends in a device removal past every pinned head.
        userChains[member] = userChain(member, 3)
        pins[2] = member to 1
        val chain = deviceVerified(4)
        assertEquals(userChain(member, 3).map { it.userHash() }, heldUserChain(member))
        server.clear()
        server += chain.take(3)
        userChains[member] = userChain(member, 2)

        assertEquals(HubChainService.Status.Behind(3, chain.drop(3)), service.load(hub))
        assertEquals("the held removal is kept", userChain(member, 3).map { it.userHash() }, heldUserChain(member))
    }

    @Test
    fun `a first-time signer the restored server holds no user chain for is proved behind, never a fork`() = runTest {
        userChains[newcomer] = userChain(newcomer, 2)
        pins[4] = newcomer to 2
        val chain = deviceVerified(4)
        server.clear()
        server += chain.take(3)
        // Registered after the backup: the server holds no user chain for them at all.
        userChains.remove(newcomer)

        assertEquals(HubChainService.Status.Behind(3, chain.drop(3)), service.load(hub))
    }

    @Test
    fun `a served user chain that rewrites a held one is refused on a full hub chain and a fork on a short one`() = runTest {
        userChains[member] = userChain(member, 3)
        pins[2] = member to 2
        pins[4] = member to 3
        val chain = deviceVerified(4)
        userChains[member] = listOf(userLink(member, 1), userLink(member, 2, hash = "rewritten"), userLink(member, 3))
        // As long as the anchor: the hub chain verifies, but the user chain was rewritten.
        val refused = service.load(hub)
        assertTrue("$refused", refused is HubChainService.Status.Refused && refused.code == "chain_user_diverged")
        // Shorter than the anchor too: never behind.
        server.clear()
        server += chain.take(3)
        val forked = service.load(hub)
        assertTrue("$forked", forked is HubChainService.Status.Fork)
    }

    @Test
    fun `a user chain nobody holds far enough is refused, never recorded as a fork`() = runTest {
        pins[2] = newcomer to 1
        server += listOf(link(1), link(2))
        val status = service.load(hub)
        assertTrue("$status", status is HubChainService.Status.Refused && status.code == "chain_user_unknown")
    }

    @Test
    fun `a carrier reply falls back to the server seal while the server is behind`() {
        val behind = HubChainService.ServerBehindException(hub)
        assertTrue(ThreadKeysService.serverSeals("sms", behind))
        assertTrue(!ThreadKeysService.serverSeals("web", behind))
        assertTrue(!ThreadKeysService.serverSeals("sms", HubChainService.SealingStoppedException(hub)))
    }

    @Test
    fun `the restore hold is read from the chain, and lapses at its time or when a read no longer reports it`() = runTest {
        restoreHoldUntil = java.time.Instant.now().plusSeconds(3600).toString()
        deviceVerified(2)
        assertTrue(service.restoreHeld(hub))
        assertFalse(service.restoreHeld(hub, System.currentTimeMillis() + 7_200_000))
        restoreHoldUntil = null
        service.load(hub)
        assertFalse(service.restoreHeld(hub))
    }

    @Test
    fun `no admin job runs in a held hub, and every job runs once the hold is gone`() = runTest {
        val ran = mutableListOf<String>()
        val probe = AdminJobRunner.Job("probe", applies = { _, _, _ -> true }, run = { _, _, hubId, _, _ -> ran += hubId })
        val runner = AdminJobRunner(service, backend.apiService, listOf(probe))
        restoreHoldUntil = java.time.Instant.now().plusSeconds(3600).toString()
        deviceVerified(2)
        runner.run(listOf(hub), signer)
        assertEquals("a held hub signs nothing", emptyList<String>(), ran)
        restoreHoldUntil = null
        runner.run(listOf(hub), signer)
        assertEquals(listOf(hub), ran)
    }
}

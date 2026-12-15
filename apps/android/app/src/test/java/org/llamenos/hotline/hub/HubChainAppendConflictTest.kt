package org.llamenos.hotline.hub

import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.ScriptedBackend
import org.llamenos.hotline.ScriptedBackend.Answer
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.crypto.CryptoService

/**
 * Which 409 from a chain append is contention (#3661). The server answers 409 both when the head
 * moved — re-read, re-sign, try again — and when it refuses the link outright.
 *
 * The crate is stood in for: what is under test is what the service does with the server's answer.
 */
class HubChainAppendConflictTest {

    private val signer = "c".repeat(64)
    private val chainPath = "/api/hubs/hub-a/chain"

    /** The server's head; the stand-in crate "verifies" whatever it is now. */
    private var headSeq = 1
    private fun hashAt(seq: Int) = seq.toString().padStart(64, '0')

    /** Scripted answers to successive appends; the last one repeats. */
    private var appendAnswers: List<() -> Answer> = emptyList()
    private var appends = 0

    private val backend = ScriptedBackend { sent ->
        when {
            sent.method == "POST" -> appendAnswers[minOf(appends++, appendAnswers.lastIndex)]()
            sent.path == chainPath -> Answer(200, """{"links":[{"seq":$headSeq}],"hasMore":false}""")
            else -> Answer(200, """{"links":[]}""")
        }
    }

    private val crypto = mockk<CryptoService> {
        every { signingPubkeyHex } returns signer
        every { isUnlocked } returns true
        every { unlockedState } returns MutableStateFlow(true)
        // The keyring every verification now loads (#2961), holding nothing.
        coEvery { v2Call(any()) } answers {
            when (val op = Json.parseToJsonElement(firstArg<String>()).jsonObject.getValue("op").jsonPrimitive.content) {
                "loadHub" -> "{}"
                "adoptGrants" -> """{"alerts":[]}"""
                "heldEpochs" -> """{"held":[]}"""
                else -> error("unexpected keyring op $op")
            }
        }
        coEvery { hubChainCall(any()) } answers {
            val op = Json.parseToJsonElement(firstArg<String>()).jsonObject.getValue("op").jsonPrimitive.content
            when (op) {
                "usersNamed" -> """{"users":[]}"""
                "verifySigchain" -> """{"activeDevicePubkeys":["$signer"],"headSeq":1,"headHash":"${hashAt(1)}"}"""
                "verify" -> verified()
                else -> error("unexpected crate op $op")
            }
        }
        coEvery { signHubIntent(any()) } answers {
            val prev = Json.parseToJsonElement(firstArg<String>()).jsonObject.getValue("prev").jsonObject
            val seq = prev.getValue("seq").jsonPrimitive.content.toInt() + 1
            """{"link":{"hub":"hub-a","seq":$seq,"entryHash":"${hashAt(seq)}"},"head":{"seq":$seq,"hash":"${hashAt(seq)}"}}"""
        }
    }

    private fun verified(): String {
        val head = """{"seq":$headSeq,"hash":"${hashAt(headSeq)}"}"""
        val state = """{"bootstrap":0,"bundles":[],"connectors":[],"founder":"$signer","groups":[],""" +
            """"head":$head,"hub":"hub-a","members":[],"rotations":[],"userHeads":[]}"""
        return """{"alerts":[],"head":$head,"hub":"hub-a","state":$state,"stateHash":"${hashAt(0)}"}"""
    }

    private val store = InMemoryKeyValueStore()
    private val service = HubChainService(backend.apiService, crypto, store, GroupKeysService(backend.apiService, crypto, store))

    private val revoke = buildJsonObject { put("type", "roleRevoke") }

    private val headMoved = {
        headSeq += 1
        Answer(409, """{"error":"The hub chain head moved","code":"chain_head_moved","head":{"seq":$headSeq,"hash":"${hashAt(headSeq)}"}}""")
    }
    private val accepted = {
        headSeq += 1
        Answer(201, """{"head":{"seq":$headSeq,"hash":"${hashAt(headSeq)}"}}""")
    }
    private val lastAdmin = {
        Answer(409, """{"error":"After this link no member of the hub could manage roles","code":"chain_last_admin"}""")
    }

    private fun sentSeqs() = backend.posts(chainPath).map {
        Json.parseToJsonElement(it.body).jsonObject.getValue("link").jsonObject.getValue("seq").jsonPrimitive.content.toInt()
    }

    private suspend fun refusalFrom(block: suspend () -> Unit): ApiException? =
        try {
            block()
            null
        } catch (e: ApiException) {
            e
        }

    @Test
    fun `a head-moved conflict is re-signed on the new head and retried until it lands`() = runTest {
        appendAnswers = listOf(headMoved, accepted)

        val result = service.appendIntents("hub-a") { listOf(revoke) }

        assertEquals("signed on seq 1, then re-signed on the moved head", listOf(2, 3), sentSeqs())
        assertEquals(3, result.head.seq)
    }

    @Test
    fun `a chain_last_admin refusal is not retried and reaches the caller as that refusal`() = runTest {
        appendAnswers = listOf(lastAdmin)

        val refusal = refusalFrom { service.appendIntents("hub-a") { listOf(revoke) } }

        assertEquals("the guard is asked once", 1, backend.posts(chainPath).size)
        assertEquals(409, refusal?.code)
        assertEquals("chain_last_admin", refusal?.errorCode)
    }

    @Test
    fun `a 409 with no code is not retried`() = runTest {
        appendAnswers = listOf({ Answer(409, """{"error":"Hub is shredded"}""") })

        val refusal = refusalFrom { service.appendIntents("hub-a") { listOf(revoke) } }

        assertEquals(1, backend.posts(chainPath).size)
        assertEquals(409, refusal?.code)
    }

    @Test
    fun `a head that keeps moving gives up with the conflict, never as success`() = runTest {
        appendAnswers = listOf(headMoved)

        val refusal = refusalFrom { service.appendIntents("hub-a") { listOf(revoke) } }

        assertEquals(3, backend.posts(chainPath).size)
        assertEquals(409, refusal?.code)
    }

    /**
     * A refusal is thrown out of the hub's queue (#3661), which since #3653 is a lock the service
     * releases on its own dispatcher. The next write to the hub must find it free: a refusal that
     * kept the queue would leave every later role write to the hub waiting for good.
     */
    private fun assertHubFreeAfter(firstAnswers: List<() -> Answer>) {
        appendAnswers = firstAnswers + accepted
        appends = 0
        val refusal = runBlocking { refusalFrom { service.appendIntents("hub-a") { listOf(revoke) } } }
        assertNotNull("the first write was refused", refusal)

        val next = runBlocking {
            withTimeoutOrNull(HANG_MS) { service.appendIntents("hub-a") { listOf(revoke) } }
        }

        assertNotNull("the hub's queue was left held by the refused write", next)
    }

    @Test
    fun `a refused write releases its hub for the next one`() =
        assertHubFreeAfter(listOf(lastAdmin))

    @Test
    fun `a write that gave up on a moving head releases its hub for the next one`() =
        assertHubFreeAfter(listOf(headMoved, headMoved, headMoved))

    private companion object {
        /** A ceiling for a hang to fail on, not a wait: the write returns as soon as it can. */
        const val HANG_MS = 10_000L
    }
}

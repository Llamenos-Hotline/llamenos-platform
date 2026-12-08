package org.llamenos.hotline.hub

import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.MountedRoutes
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedRoutes.Route
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.screenshots.ScreenshotTestApp
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * A removal rotates in the removing admin's own action (#2961). The crate is
 * stood in for: a group stays stale until an appended link rotates it, and a
 * grant is owed for each rotation that landed. Desktop holds the same cases
 * (`src/client/lib/hub-chain.test.ts`).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = ScreenshotTestApp::class)
class HubChainRemovalRotationTest {

    private val hub = "hub-a"
    private val signer = "a".repeat(64)
    private val member = "b".repeat(64)

    private data class Stale(val group: String, val departed: List<String>, val kind: String = "purpose")

    private var stale = listOf<Stale>()
    private var memberBundles = listOf<String>()
    private var signerPermissions = listOf("hubs:manage-members")

    /** Appended links, in order: each role intent's type, each group epoch as `reason:group`. */
    private val appended = mutableListOf<String>()

    /** The 1-based chain POST the server refuses, if any. */
    private var refusedPost = 0
    private var posts = 0
    private val granted = mutableListOf<String>()

    private fun hash(seq: Int) = seq.toString(16).padStart(64, '0')

    private fun landed() = appended.filter { ':' in it }.map { it.substringAfter(':') }

    private fun array(items: List<String>) = items.joinToString(",", "[", "]")

    private fun strings(items: List<String>) = array(items.map { "\"$it\"" })

    private fun verifiedJson(): String {
        val seq = 4 + appended.size
        val bundles = array(listOf("role-volunteer", "role-reviewer").map { """{"bundle":"$it","permissions":[],"permsHash":"${hash(1)}"}""" })
        val held = if (appended.any { it == "roleRevoke" }) emptyList() else memberBundles
        val members = array(
            listOfNotNull(
                """{"user":"$signer","bundles":["role-hub-admin"],"permissions":${strings(signerPermissions)}}""",
                if (held.isEmpty()) null else """{"user":"$member","bundles":${strings(held)},"permissions":[]}""",
            ),
        )
        val head = """{"seq":$seq,"hash":"${hash(seq)}"}"""
        return """{"alerts":[],"head":$head,"hub":"$hub","stateHash":"${hash(0)}","state":{"bootstrap":0,"founder":"$signer",
            "bundles":$bundles,"connectors":[],"groups":[],"head":$head,"hub":"$hub","members":$members,"rotations":[],"userHeads":[]}}"""
    }

    private fun parse(raw: String): JsonObject = Json.parseToJsonElement(raw).jsonObject

    private fun JsonObject.string(key: String) = getValue(key).jsonPrimitive.content

    private val crypto = mockk<CryptoService> {
        every { signingPubkeyHex } returns signer
        every { isUnlocked } returns true
        every { unlockedState } returns MutableStateFlow(true)
        coEvery { hubChainCall(any()) } answers {
            when (val op = parse(firstArg()).string("op")) {
                "usersNamed" -> """{"users":[]}"""
                "verify" -> verifiedJson()
                "verifySigchain" -> """{"activeDevicePubkeys":["$signer"],"headSeq":1,"headHash":"${hash(1)}"}"""
                "vocabulary" -> """{"roleManagement":"hubs:manage-members","readerPurposes":{}}"""
                else -> error("unexpected hub-chain op $op")
            }
        }
        coEvery { signHubIntent(any()) } answers {
            val request = parse(firstArg())
            val seq = request.getValue("prev").jsonObject.getValue("seq").jsonPrimitive.int + 1
            """{"link":{"intent":${request.getValue("intent")}},"head":{"seq":$seq,"hash":"${hash(seq)}"}}"""
        }
        coEvery { v2Call(any()) } answers {
            val request = parse(firstArg())
            when (val op = request.string("op")) {
                "loadHub" -> "{}"
                "adoptGrants" -> """{"alerts":[]}"""
                "heldEpochs" -> """{"held":[]}"""
                "rotationPending" -> {
                    val pending = stale.filter { it.group !in landed() }
                        .map { """{"group":"${it.group}","kind":"${it.kind}","departed":${strings(it.departed)}}""" }
                    """{"pending":${array(pending)}}"""
                }
                "rotateGroup" -> """{"rotate":"${request.getValue("target").jsonObject.string("group")}","reason":"${request.string("reason")}"}"""
                "pendingGrants" -> """{"grants":${array(landed().map { """{"group":"$it"}""" })}}"""
                else -> error("unexpected keyring op $op")
            }
        }
    }

    private val server = MountedServer(
        MountedRoutes(
            Route("GET", "/api/hubs/:hubId/chain") { json("""{"links":[{"seq":1}],"hasMore":false}""") },
            Route("POST", "/api/hubs/:hubId/chain") { call ->
                if (++posts == refusedPost) {
                    json("""{"error":"unavailable"}""", 500)
                } else {
                    val link = parse(call.body).getValue("link").jsonObject
                    appended += link["intent"]?.jsonObject?.string("type") ?: "${link.string("reason")}:${link.string("rotate")}"
                    json("{}", 201)
                }
            },
            Route("GET", "/api/users/:pubkey/sigchain") { json("""{"links":[]}""") },
            Route("GET", "/api/hubs/:hubId/keys/grants") { json("""{"grants":[]}""") },
            Route("GET", "/api/hubs/:hubId/keys/grants/index") { json("""{"existing":[]}""") },
            Route("POST", "/api/hubs/:hubId/keys/grants") { call ->
                val grants = parse(call.body).getValue("grants").jsonArray
                granted += grants.map { it.jsonObject.string("group") }
                json("""{"stored":${grants.size}}""")
            },
        ),
    )

    private val service = HubChainService(
        server.apiService,
        crypto,
        InMemoryKeyValueStore(),
        GroupKeysService(server.apiService, crypto),
    )

    @After
    fun tearDown() = server.shutdown()

    private fun setBundles(bundles: List<String>) = runBlocking { service.setMemberBundles(hub, member, bundles) }

    @Test
    fun `signs the revoke, then a removal epoch for every group the member could hold, and grants them`() {
        memberBundles = listOf("role-volunteer")
        stale = listOf(
            Stale("members", listOf(member)),
            // Not theirs to rotate here: a user group (only its subject signs), and a
            // group stale for someone else (the background job's).
            Stale("theirs", listOf(member), kind = "user"),
            Stale("escrowed", listOf("")),
            Stale("responders", listOf(member, "")),
        )
        val pending = setBundles(emptyList())
        assertEquals(listOf("roleRevoke", "removal:members", "removal:responders"), appended)
        assertEquals(listOf("members", "responders"), granted)
        assertEquals(0, pending)
    }

    @Test
    fun `a role change that takes a bundle away rotates in the same action too`() {
        memberBundles = listOf("role-reviewer")
        stale = listOf(Stale("admin", listOf(member)))
        setBundles(listOf("role-volunteer"))
        assertEquals(listOf("roleGrant", "roleRevoke", "removal:admin"), appended)
    }

    @Test
    fun `a refused rotation leaves the removal standing and the groups rotation pending`() {
        memberBundles = listOf("role-volunteer")
        stale = listOf(Stale("members", listOf(member)), Stale("responders", listOf(member)))
        // The revoke lands; the first epoch lands; the second is refused.
        refusedPost = 3
        val pending = setBundles(emptyList())
        assertEquals(listOf("roleRevoke", "removal:members"), appended)
        assertEquals(1, pending)
        // The epoch that did land is still handed out: only this device holds its secret.
        assertEquals(listOf("members"), granted)
    }

    @Test
    fun `a join rotates nothing - new members are granted the existing epochs`() {
        // Stale for an earlier reason: a join is no authority to act on it.
        stale = listOf(Stale("members", listOf(member)))
        val pending = setBundles(listOf("role-volunteer"))
        assertEquals(listOf("roleGrant"), appended)
        assertEquals(0, pending)
    }

    @Test
    fun `a signer without role management signs no epoch`() {
        memberBundles = listOf("role-volunteer")
        signerPermissions = listOf("calls:answer")
        stale = listOf(Stale("members", listOf(member)))
        val pending = setBundles(emptyList())
        assertEquals(listOf("roleRevoke"), appended)
        assertEquals(1, pending)
    }
}

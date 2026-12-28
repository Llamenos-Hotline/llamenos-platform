package org.llamenos.hotline.hub

import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.MountedRoutes
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedRoutes.Route
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.screenshots.ScreenshotTestApp
import org.llamenos.protocol.HubChainState
import org.llamenos.protocol.SealedConstants
import org.llamenos.protocol.ShippedRoles
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * A removal rotates in the removing admin's own action (#2961), the admin jobs are its
 * backstop on Android too, and a rotation's link is appended WITH its grants, so the
 * epoch survives a lock or a kill right after the append (#3247). The crate is stood
 * in for: a group stays stale until an appended link rotates it; a rotation's secret
 * is in this process's keyring ([heldGroups]) from the moment it is built, a lock
 * zeroes it, and only a grant the server stores brings it back. Desktop holds the same
 * cases (`src/client/lib/hub-chain.test.ts`, `src/client/lib/group-keys.test.ts`).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = ScreenshotTestApp::class)
class HubChainRemovalRotationTest {

    /** The hub under test; a founding test switches it to the hub it created. */
    private var hub = "hub-a"
    private val signer = "a".repeat(64)
    private val member = "b".repeat(64)

    private data class Stale(
        val group: String,
        val departed: List<String>,
        val kind: String = "purpose",
        val subject: String = group,
        val firstMembers: List<String> = emptyList(),
    )

    /** The users and bundles a landed `roleGrant` named, in order. */
    private val grantedUsers = mutableListOf<String>()
    private val grantedBundles = mutableListOf<String>()
    /** Set by a race test: another device completed the remaining write after this one's first link. */
    private var completedByOtherDevice: List<String>? = null

    private var stale = listOf<Stale>()
    /** Groups the crate judges unheld from the grant index it is given (#3729): pending with `restore`. */
    private var unheld = listOf<String>()
    /** The `existing` grant index each `rotationPending` request carried. */
    private val pendingAskedWith = mutableListOf<JsonElement?>()
    private var memberBundles = listOf<String>()
    private var signerPermissions = listOf("hubs:manage-members")

    /** Whether the chain declares this signer's own user group (`mine`). */
    private var ownUserGroup = false

    /**
     * The purpose groups the chain declares, by subject (group id = `g-<subject>`). A set-up
     * hub: every channel's responders group, so `maintain-groups` has none to create unless
     * a test takes one away or names a reader purpose in [readerPurposes].
     */
    private val purposeSubjects = SealedConstants.THREAD_CHANNELS.map { SealedConstants.respondersSubject(it) }.toMutableList()

    /** The crate vocabulary's reader purposes. */
    private var readerPurposes = mapOf<String, List<String>>()

    /** The catalogue version the chain is at, absent at version 1 as the crate leaves it. */
    private var chainCatalog: Int? = null

    /** The reader purposes the crate names only from catalogue version 2 on. */
    private val purposesFrom2 = setOf("shift-availability")

    /** The newest catalogue version the stub crate knows: the one its genesis pins. */
    private val crateCatalog = 2

    /** The founder bundles `GET /hubs/founding` serves: the shipped hub-admin role, at the crate's catalogue. */
    private var foundingServed = """{"bundles":[${shippedBundle("role-hub-admin", crateCatalog)}],"catalogVersion":$crateCatalog}"""

    /** What `GET /hubs/:hubId/bundles` serves; null when a test never asks for it. */
    private var bundlesServed: String? = null

    /** How many hubs the server was asked to create. */
    private var hubsCreated = 0

    private fun shippedBundle(bundle: String, version: Int, extra: List<String> = emptyList()) =
        """{"bundle":"$bundle","permissions":${strings(ShippedRoles.permissions(bundle, version)!! + extra)}}"""

    /** The rotation policies the chain declares: group id to period in days. */
    private val rotations = mutableMapOf<String, Int>()

    /** The stale headers the server lists, and the re-wraps it was sent, in order. */
    private var staleHeaders = listOf<String>()
    private val rewrapped = mutableListOf<String>()

    /** What the chain's policies grant each role; a role not listed grants nothing. */
    private var bundlePermissions = mapOf<String, List<String>>()

    /** The members the server says redeemed an invite, each with the bundles its inviter signed for. */
    private var pending = mapOf<String, List<String>>()

    /** Runs as the server answers the pending list: what changes between the review and the signature. */
    private var onPendingListed: () -> Unit = {}

    /** The members the server reports erased. */
    private var erased = listOf<String>()

    /** The crate's `unreachable` answer to `pendingGrants`: `(user, reason)` pairs, all of group `g-unreach` epoch 2. */
    private var unreachable = listOf<Pair<String, String>>()

    /** Whether the server refuses every grant upload (a batch failing `verifyGrant`). */
    private var grantsRefused = false

    /** Every grant handed to `adoptGrants`, by group. */
    private val adopted = mutableListOf<String>()

    /** The groups whose epoch this device's keyring holds a secret for: what a lock zeroes. */
    private val heldGroups = mutableSetOf<String>()

    /** Locked: the keyring is zeroed and every keyring op refuses, as `CryptoService.lock` leaves it. */
    private var locked = false

    /** Lock the device the instant the server answers 201 to a rotation's append. */
    private var lockAfterRotation = false

    /** Appended links, in order: each role intent's type, each group epoch as `reason:group`. */
    private val appended = mutableListOf<String>()

    /** The 1-based chain POST the server refuses, if any. */
    private var refusedPost = 0

    /** How the server refuses [refusedPost]: its status and its error body. */
    private var refusal = 500 to """{"error":"unavailable"}"""
    private var posts = 0
    private val granted = mutableListOf<String>()

    /** The founding's group progress (#4000) as it stood when each group epoch was appended. */
    private val foundingProgressAtRotation = mutableListOf<GroupKeysService.FoundingGroupsProgress?>()

    private fun hash(seq: Int) = seq.toString(16).padStart(64, '0')

    private fun landed() = appended.filter { ':' in it }.map { it.substringAfter(':') }

    private fun array(items: List<String>) = items.joinToString(",", "[", "]")

    private fun strings(items: List<String>) = array(items.map { "\"$it\"" })

    private fun verifiedJson(): String {
        val seq = 4 + appended.size
        val bundles = array(listOf("role-volunteer", "role-reviewer").map { """{"bundle":"$it","permissions":${strings(bundlePermissions[it].orEmpty())},"permsHash":"${hash(1)}"}""" })
        val held = when {
            appended.isNotEmpty() && completedByOtherDevice != null -> completedByOtherDevice.orEmpty()
            appended.any { it == "roleRevoke" } -> emptyList()
            else -> (memberBundles + grantedBundles).distinct()
        }
        val members = array(
            listOfNotNull(
                """{"user":"$signer","bundles":["role-hub-admin"],"permissions":${strings(signerPermissions)}}""",
                if (held.isEmpty()) null else """{"user":"$member","bundles":${strings(held)},"permissions":[]}""",
            ),
        )
        val head = """{"seq":$seq,"hash":"${hash(seq)}"}"""
        return """{"alerts":[],"head":$head,"hub":"$hub","stateHash":"${hash(0)}","state":{"bootstrap":0,"founder":"$signer",
            "bundles":$bundles,"connectors":[],"groups":${groupsJson()},"head":$head,"hub":"$hub","members":$members,"rotations":${rotationsJson()},"userHeads":[]${chainCatalog?.let { ""","catalogVersion":$it""" }.orEmpty()}}}"""
    }

    private fun groupsJson(): String {
        val own = if (!ownUserGroup) emptyList() else
            listOf("""{"epoch":1,"format":2,"group":"mine","kind":"user","members":["$signer"],"pk":"${hash(9)}","reason":"create","subject":"$signer"}""")
        // A purpose group this run created is on the chain from its append on.
        val created = appended.filter { it.startsWith("create:g-") }.map { it.removePrefix("create:g-") }
        val purpose = (purposeSubjects + created).distinct().map {
            """{"epoch":1,"format":2,"group":"g-$it","kind":"purpose","members":[],"pk":"${hash(8)}","reason":"create","subject":"$it"}"""
        }
        return array(own + purpose)
    }

    private fun rotationsJson(): String {
        val declared = rotations + appended.filter { it.startsWith("rotationPolicy:") }.associate { it.removePrefix("rotationPolicy:") to 7 }
        return array(declared.map { (group, days) -> """{"group":"$group","periodDays":$days}""" })
    }

    /** This signer's own grant of a landed group's new epoch, as the crate would make it. */
    private fun ownGrant(group: String) = """{"hub":"$hub","group":"$group","epoch":2,"rkeyId":"rk-$group","ownerUser":"$signer"}"""

    private fun parse(raw: String): JsonObject = Json.parseToJsonElement(raw).jsonObject

    private fun JsonObject.string(key: String) = getValue(key).jsonPrimitive.content

    private val crypto = mockk<CryptoService> {
        every { signingPubkeyHex } returns signer
        every { isUnlocked } answers { !locked }
        every { unlockedState } returns MutableStateFlow(true)
        coEvery { hubChainCall(any()) } answers {
            when (val op = parse(firstArg()).string("op")) {
                "usersNamed" -> """{"users":[]}"""
                "verify" -> verifiedJson()
                // The crate's verdict: the record as its inviter signed it.
                "verifyInvite" -> {
                    val invite = parse(firstArg()).getValue("invite").jsonObject
                    """{"hub":"$hub","inviter":"${invite.string("inviter")}","inviteCodeHash":"${invite.string("inviteCodeHash")}","bundles":${invite.getValue("bundles")}}"""
                }
                "verifySigchain" -> """{"activeDevicePubkeys":["$signer"],"headSeq":1,"headHash":"${hash(1)}"}"""
                "vocabulary" -> {
                    val at = parse(firstArg())["catalogVersion"]?.jsonPrimitive?.int ?: 2
                    val known = readerPurposes.filterKeys { at >= 2 || it !in purposesFrom2 }
                    """{"roleManagement":"hubs:manage-members","readerPurposes":${Json.encodeToString(known)},"catalogVersion":$crateCatalog}"""
                }
                else -> error("unexpected hub-chain op $op")
            }
        }
        coEvery { signHubIntent(any()) } answers {
            val request = parse(firstArg())
            // A genesis has no `prev`: it is seq 1.
            val seq = ((request["prev"] as? JsonObject)?.getValue("seq")?.jsonPrimitive?.int ?: 0) + 1
            """{"link":{"intent":${request.getValue("intent")}},"head":{"seq":$seq,"hash":"${hash(seq)}"}}"""
        }
        coEvery { v2Call(any()) } answers {
            check(!locked) { "Device is locked" }
            val request = parse(firstArg())
            when (val op = request.string("op")) {
                "loadHub" -> "{}"
                "adoptGrants" -> {
                    val groups = request.getValue("grants").jsonArray.map { it.jsonObject.string("group") }
                    adopted += groups
                    heldGroups += groups
                    """{"alerts":[]}"""
                }
                "heldEpochs" -> """{"held":${array(heldGroups.filter { it in landed() }.map { """{"group":"$it","epoch":2}""" })}}"""
                "rotationPending" -> {
                    pendingAskedWith += request["existing"]
                    // As the crate derives it from the chain: a memberless group is pending
                    // for its first members only once a grant to one of them has landed.
                    val pending = stale.filter { it.group !in landed() && (it.departed.isNotEmpty() || it.firstMembers.any { u -> u in grantedUsers }) }
                        .map {
                            """{"group":"${it.group}","kind":"${it.kind}","subject":"${it.subject}","epoch":1,"departed":${strings(it.departed)},"firstMembers":${strings(it.firstMembers)},"reason":"${if (it.departed.isNotEmpty()) "removal" else "first_member"}"}"""
                        } + unheld.filter { it !in landed() }.map {
                            """{"group":"$it","kind":"purpose","subject":"$it","epoch":1,"departed":[],"firstMembers":[],"reason":"restore"}"""
                        }
                    """{"pending":${array(pending)}}"""
                }
                "rotateGroup" -> {
                    val target = request.getValue("target").jsonObject
                    val group = target["group"]?.jsonPrimitive?.content
                        ?: if (target.string("kind") == "purpose") "g-${target.string("subject")}" else "user-of-${target.string("subject")}"
                    heldGroups += group
                    """{"link":{"rotate":"$group","reason":"${request.string("reason")}","body":{"group":"$group","epoch":2}},"grants":[${ownGrant(group)}],"unreachable":[]}"""
                }
                "pendingGrants" -> {
                    val have = request.getValue("existing").jsonArray.map { it.jsonObject.string("rkeyId") }
                    val missing = array(unreachable.map { (user, reason) -> """{"group":"g-unreach","epoch":2,"user":"$user","reason":"$reason"}""" })
                    """{"grants":${array(heldGroups.filter { it in landed() && "rk-$it" !in have }.map(::ownGrant))},"unreachable":$missing}"""
                }
                "rewrap" -> {
                    val header = request.getValue("header").jsonObject
                    check(request.getValue("to").jsonObject.string("group") == header.string("rid")) { "a re-wrap names another group" }
                    if (header.string("rid") == "unheld") throw org.llamenos.hotline.crypto.CryptoException("no secret for this header")
                    """{"tier":${header.getValue("tier")},"hk":1,"rid":"${header.string("rid")}","epoch":2,"enc":"e","ct":"c","head":{"seq":1,"hash":"${hash(1)}"}}"""
                }
                else -> error("unexpected keyring op $op")
            }
        }
    }

    private fun pendingJson(user: String, bundles: List<String>, codeHash: String): String {
        val head = """{"seq":1,"hash":"${hash(1)}"}"""
        val invite = """{"hub":"$hub","inviteCodeHash":"$codeHash","bundles":${strings(bundles)},"anchor":$head,"inviter":"$signer",""" +
            """"inviterUserHead":$head,"inviterDevice":"$signer","sig":"00"}"""
        return """{"pubkey":"$user","bundles":${strings(bundles)},"invitedBy":"$signer","createdAt":"2026-01-01T00:00:00Z","invites":[$invite]}"""
    }

    private val server = MountedServer(
        MountedRoutes(
            Route("GET", "/api/hubs/:hubId/chain") { json("""{"links":[{"seq":1}],"hasMore":false}""") },
            // The founder role: role management, the permission that authorises a purpose group.
            Route("GET", "/api/hubs/founding") { json(foundingServed) },
            Route("GET", "/api/hubs/:hubId/bundles") { json(bundlesServed ?: error("unexpected bundles request")) },
            Route("POST", "/api/hubs") { call ->
                hubsCreated++
                hub = parse(call.body).string("id")
                json("""{"hub":{"id":"$hub","name":"New hub"}}""", 201)
            },
            Route("POST", "/api/hubs/:hubId/chain") { call ->
                if (++posts == refusedPost) {
                    json(refusal.second, refusal.first)
                } else {
                    val body = parse(call.body)
                    val link = body.getValue("link").jsonObject
                    val intent = link["intent"]?.jsonObject
                    if ("rotate" in link) foundingProgressAtRotation += service.groupKeys.pendingWork.value[hub]?.foundingGroups
                    appended += when {
                        intent == null -> "${link.string("reason")}:${link.string("rotate")}"
                        intent.string("type") == "rotationPolicy" -> "rotationPolicy:${intent.string("group")}"
                        else -> intent.string("type")
                    }
                    link["intent"]?.jsonObject?.takeIf { it.string("type") == "roleGrant" }?.let {
                        grantedUsers += it.string("user")
                        grantedBundles += it.string("bundle")
                    }
                    // One transaction: the link and the grants sent with it.
                    granted += body["grants"]?.jsonArray.orEmpty().map { it.jsonObject.string("group") }
                    if (lockAfterRotation && "rotate" in link) {
                        locked = true
                        heldGroups.clear()
                    }
                    json("{}", 201)
                }
            },
            Route("GET", "/api/users/:pubkey/sigchain") { json("""{"links":[]}""") },
            Route("GET", "/api/hubs/:hubId/keys/grants") { json("""{"grants":${array(granted.map(::ownGrant))}}""") },
            Route("GET", "/api/hubs/:hubId/keys/grants/index") {
                json("""{"existing":${array(granted.map { """{"group":"$it","epoch":2,"rkeyId":"rk-$it"}""" })}}""")
            },
            Route("POST", "/api/hubs/:hubId/keys/grants") { call ->
                if (grantsRefused) {
                    json("""{"error":"grant_unknown_group"}""", 400)
                } else {
                    val grants = parse(call.body).getValue("grants").jsonArray
                    granted += grants.map { it.jsonObject.string("group") }
                    json("""{"stored":${grants.size}}""")
                }
            },
            Route("GET", "/api/hubs/:hubId/pending-members") {
                val listed = array(pending.entries.mapIndexed { i, (user, bundles) -> pendingJson(user, bundles, hash(100 + i)) })
                onPendingListed()
                json("""{"members":$listed}""")
            },
            Route("GET", "/api/hubs/:hubId/erased-members") { json("""{"members":${strings(erased)}}""") },
            Route("GET", "/api/hubs/:hubId/keys/stale-headers") {
                json(
                    """{"stale":${array(staleHeaders.map { rid ->
                        """{"doc":{"hub":"$hub","typeRef":"tag","doc":"d-$rid","schemaVersion":1},"header":{"tier":4,"hk":1,"rid":"$rid","epoch":1,"enc":"e","ct":"c","head":{"seq":1,"hash":"${hash(1)}"}}}"""
                    })}}""",
                )
            },
            Route("POST", "/api/hubs/:hubId/keys/headers/rewrap") { call ->
                val body = parse(call.body)
                rewrapped += "${body.getValue("doc").jsonObject.string("doc")}@${body.getValue("from").jsonObject.getValue("epoch")}->${body.getValue("to").jsonObject.getValue("epoch")}"
                json("""{"replaced":true}""")
            },
        ),
    )

    private val store = InMemoryKeyValueStore()

    private val service: HubChainService = HubChainService(server.apiService, crypto, store, GroupKeysService(server.apiService, crypto, store))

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
    fun `a partial revoke and an empty re-decision still rotates the removal`() {
        memberBundles = listOf("role-a", "role-b")
        stale = listOf(Stale("admin", listOf(member)))
        refusedPost = 2
        refusal = 409 to """{"error":"The hub chain head moved","code":"chain_head_moved"}"""

        val pending = setBundles(emptyList())

        assertEquals(listOf("roleRevoke", "removal:admin"), appended)
        assertEquals(0, pending)
    }

    @Test
    fun `a partial first-member grant and an empty re-decision still rotates the group`() {
        stale = listOf(Stale("fax", emptyList(), firstMembers = listOf(member)))
        refusedPost = 2
        refusal = 409 to """{"error":"The hub chain head moved","code":"chain_head_moved"}"""
        completedByOtherDevice = listOf("role-reviewer", "role-volunteer")

        val pending = setBundles(listOf("role-reviewer", "role-volunteer"))

        assertEquals(listOf("roleGrant", "first_member:fax"), appended)
        assertEquals(0, pending)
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

    // #2961 ruling on empty groups, invariant 11: a group gets its first member through a
    // grant an admin client signs, so that admin is online then. It rotates the group in
    // the same pass. Desktop holds the same cases (`src/client/lib/hub-chain.test.ts`).
    @Test
    fun `a grant that gives a memberless group its first member - the same admin pass leaves it NOT pending`() {
        stale = listOf(Stale("fax", emptyList(), firstMembers = listOf(member)))
        assertEquals(emptyList<GroupKeysService.RotationPending>(), runBlocking { service.groupKeys.rotationPending(hub) })
        val pending = setBundles(listOf("role-volunteer"))
        assertEquals(listOf("roleGrant", "first_member:fax"), appended)
        // The rotation is what grants the new member, with its link.
        assertEquals(listOf("fax"), granted)
        assertEquals(0, pending)
        assertEquals(emptyList<GroupKeysService.RotationPending>(), runBlocking { service.groupKeys.rotationPending(hub) })
    }

    @Test
    fun `a first member's grant rotates only the groups it gave them, not one pending for another reason`() {
        val other = "c".repeat(64)
        stale = listOf(
            Stale("fax", emptyList(), firstMembers = listOf(member)),
            Stale("members", listOf(other)),
            Stale("sms", emptyList(), firstMembers = listOf(other)),
        )
        setBundles(listOf("role-volunteer"))
        assertEquals(listOf("roleGrant", "first_member:fax"), appended)
        assertEquals(listOf("members"), runBlocking { service.groupKeys.rotationPending(hub) }.map { it.group })
    }

    @Test
    fun `a role change that revokes and grants rotates the first-member group with the removal`() {
        memberBundles = listOf("role-reviewer")
        stale = listOf(Stale("admin", listOf(member)), Stale("fax", emptyList(), firstMembers = listOf(member)))
        setBundles(listOf("role-volunteer"))
        assertEquals(listOf("roleGrant", "roleRevoke", "removal:admin", "first_member:fax"), appended)
    }

    @Test
    fun `a refused first-member rotation leaves the grant standing and maintain-groups rotates it`() {
        stale = listOf(Stale("fax", emptyList(), firstMembers = listOf(member)))
        // The grant lands; the rotation is refused.
        refusedPost = 2
        val pending = setBundles(listOf("role-volunteer"))
        assertEquals(listOf("roleGrant"), appended)
        assertEquals(1, pending)
        runBlocking { AdminJobRunner.MAINTAIN_GROUPS.run(service, server.apiService, hub, signer, state()) }
        assertEquals(listOf("roleGrant", "first_member:fax"), appended)
        assertEquals(emptyList<GroupKeysService.RotationPending>(), runBlocking { service.groupKeys.rotationPending(hub) })
    }

    @Test
    fun `signing a pending member in rotates the groups it gives a first member in the same pass`() {
        stale = listOf(Stale("fax", emptyList(), firstMembers = listOf(member)))
        val grant = buildJsonObject {
            put("type", JsonPrimitive("roleGrant"))
            put("user", JsonPrimitive(member))
            put("bundle", JsonPrimitive("role-volunteer"))
        }
        runBlocking { service.signMemberIn(hub, member) { listOf(grant) } }
        assertEquals(listOf("roleGrant", "first_member:fax"), appended)
        assertEquals(listOf("fax"), granted)
        assertEquals(emptyList<GroupKeysService.RotationPending>(), runBlocking { service.groupKeys.rotationPending(hub) })
        // Nothing granted, nothing rotated.
        val before = appended.toList()
        runBlocking { service.signMemberIn(hub, member) { emptyList() } }
        assertEquals(before, appended)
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

    @Test
    fun `an admin demoted on a mobile-only hub is rotated out of the admin group in the same action`() {
        // The role-hub-admin revoke leaves `admin` holding an epoch the demoted user has.
        memberBundles = listOf("role-hub-admin", "role-volunteer")
        stale = listOf(Stale("admin", listOf(member)))
        val pending = setBundles(listOf("role-volunteer"))
        assertEquals(listOf("roleRevoke", "removal:admin"), appended)
        assertEquals(listOf("admin"), granted)
        assertEquals(0, pending)
    }

    @Test
    fun `a failed grant upload after a rotation loses nothing - its grants were stored with its link`() {
        memberBundles = listOf("role-volunteer")
        stale = listOf(Stale("members", listOf(member)))
        grantsRefused = true
        val pending = setBundles(emptyList())
        assertEquals(listOf("roleRevoke", "removal:members"), appended)
        // Stored in the append's own transaction, before any upload could fail (#3247).
        assertEquals(listOf("members"), granted)
        assertEquals(0, pending)
        assertEquals(emptyList<JsonObject>(), runBlocking { service.groupKeys.outbox(hub) })
        assertEquals(emptySet<String>(), service.groupKeys.awaitingGrants.value[hub].orEmpty())
    }

    @Test
    fun `a lock right after a rotation's 201 loses no epoch - the next pass re-adopts it from the server`() {
        memberBundles = listOf("role-volunteer")
        stale = listOf(Stale("members", listOf(member)))
        lockAfterRotation = true
        // Locked mid-action, the rest of it refuses (the keyring is gone); the removal
        // and the rotation that landed stand.
        runCatching { setBundles(emptyList()) }
        assertEquals(listOf("roleRevoke", "removal:members"), appended)
        // The lock zeroed the only in-process copy of the new epoch's secret.
        assertTrue(locked)
        assertEquals(emptySet<String>(), heldGroups.toSet())

        // Unlocked again (or restarted): a fresh service's first verification adopts the
        // epoch from the grant the server stored with the link.
        locked = false
        lockAfterRotation = false
        adopted.clear()
        val restarted = HubChainService(server.apiService, crypto, store, GroupKeysService(server.apiService, crypto, store))
        runBlocking { restarted.load(hub) }
        assertEquals(listOf("members"), adopted)
        assertTrue(GroupKeysService.HeldEpoch("members", 2) in restarted.groupKeys.heldEpochs.value[hub].orEmpty())
    }

    @Test
    fun `the grant job throws when the upload fails - it is never logged and forgotten`() {
        memberBundles = listOf("role-volunteer")
        stale = listOf(Stale("members", listOf(member)))
        setBundles(emptyList())
        // A grant the server does not hold yet (a member's new device, say): the job owes it.
        granted.clear()
        grantsRefused = true
        val failure = runCatching { runBlocking { service.groupKeys.grantPendingEpochs(hub) } }
        assertTrue(failure.isFailure)
        assertEquals(setOf("members"), service.groupKeys.awaitingGrants.value[hub])
        // Kept on disk and retried: once the server takes it, nothing is pending.
        grantsRefused = false
        runBlocking { service.groupKeys.grantPendingEpochs(hub) }
        assertEquals(listOf("members"), granted)
        assertEquals(emptySet<String>(), service.groupKeys.awaitingGrants.value[hub])
    }

    @Test
    fun `the admin jobs sign an erased member off the chain and rotate what they could read`() {
        memberBundles = listOf("role-volunteer")
        ownUserGroup = true
        erased = listOf(member)
        stale = listOf(Stale("members", listOf(member)), Stale("theirs", listOf(member), kind = "user"))
        runBlocking {
            AdminJobRunner(service, server.apiService).run(listOf(hub), signer)
        }
        assertEquals(listOf("roleRevoke", "removal:members"), appended)
        assertEquals(listOf("members"), granted)
        // Who is erased is the server's word, and its audit entry may not say so: this
        // device does, to the admin whose device signed it.
        assertEquals(listOf(member), service.groupKeys.erasureRevoked.value[hub])
        // The job runs unattended: the notice survives a lock and a restart, until an
        // admin dismisses it (#3247).
        service.groupKeys.reset()
        val restarted = GroupKeysService(server.apiService, crypto, store)
        assertEquals(listOf(member), restarted.erasureRevoked.value[hub])
        restarted.dismissErasureRevoked(hub)
        assertEquals(null, restarted.erasureRevoked.value[hub])
        assertEquals(null, GroupKeysService(server.apiService, crypto, store).erasureRevoked.value[hub])
        // A wipe empties the store: the next lock shows nothing, and no stale copy is
        // written back by a later notice.
        restarted.noteErasureRevoked(hub, member)
        store.clear()
        restarted.reset()
        assertEquals(emptyMap<String, List<String>>(), restarted.erasureRevoked.value)
        restarted.noteErasureRevoked("$hub-other", member)
        assertEquals(mapOf("$hub-other" to listOf(member)), restarted.erasureRevoked.value)
    }

    @Test
    fun `an admin's own removal is not shown as an erasure's`() {
        memberBundles = listOf("role-volunteer")
        stale = listOf(Stale("members", listOf(member)))
        setBundles(emptyList())
        assertEquals(listOf("roleRevoke", "removal:members"), appended)
        // A notice on every revoke would hide the one a server talked this device into.
        assertEquals(null, service.groupKeys.erasureRevoked.value[hub])
    }

    @Test
    fun `an erased member another device already signed out is not shown here`() {
        ownUserGroup = true
        erased = listOf(member)
        runBlocking { AdminJobRunner(service, server.apiService).run(listOf(hub), signer) }
        assertEquals(emptyList<String>(), appended)
        assertEquals(null, service.groupKeys.erasureRevoked.value[hub])
    }

    @Test
    fun `maintain-groups rotates a group a replaced escrow key can still read`() {
        stale = listOf(Stale("admin", listOf("")))
        runBlocking { AdminJobRunner.MAINTAIN_GROUPS.run(service, server.apiService, hub, signer, service.verified.value[hub]?.state ?: state()) }
        assertEquals(listOf("removal:admin"), appended)
    }

    @Test
    fun `a keyring link that lost a head race is re-decided on the new head and lands`() {
        stale = listOf(Stale("admin", listOf("")))
        refusedPost = 1
        refusal = 409 to """{"error":"The hub chain head moved","code":"chain_head_moved"}"""
        runBlocking { AdminJobRunner.MAINTAIN_GROUPS.run(service, server.apiService, hub, signer, state()) }
        assertEquals(2, posts)
        assertEquals(listOf("removal:admin"), appended)
    }

    @Test
    fun `a keyring link refused by any other 409 is not retried and reaches the caller as that refusal`() {
        stale = listOf(Stale("admin", listOf("")))
        refusedPost = 1
        refusal = 409 to """{"error":"The hub would have no admin left","code":"chain_last_admin"}"""
        val failure = runCatching {
            runBlocking { AdminJobRunner.MAINTAIN_GROUPS.run(service, server.apiService, hub, signer, state()) }
        }.exceptionOrNull()
        // Re-signing cannot change a refusal that is not a lost race (#3661).
        assertEquals(1, posts)
        assertEquals("chain_last_admin", (failure as? ApiException)?.errorCode)
        assertEquals(emptyList<String>(), appended)
    }

    @Test
    fun `a member rotates their own user group when the crate says it is due`() {
        ownUserGroup = true
        signerPermissions = listOf("calls:answer")
        stale = listOf(Stale("mine", listOf(""), kind = "user", subject = signer))
        runBlocking { AdminJobRunner.MAINTAIN_OWN_USER_GROUP.run(service, server.apiService, hub, signer, state()) }
        assertEquals(listOf("removal:mine"), appended)
    }

    @Test
    fun `a member whose own user group is current signs nothing`() {
        ownUserGroup = true
        runBlocking { AdminJobRunner.MAINTAIN_OWN_USER_GROUP.run(service, server.apiService, hub, signer, state()) }
        assertEquals(emptyList<String>(), appended)
    }

    @Test
    fun `maintain-groups creates every missing purpose group before any rotation, then declares their schedules`() {
        readerPurposes = mapOf("admin" to listOf("settings:manage"), "members" to emptyList())
        purposeSubjects.remove(SealedConstants.respondersSubject("sms"))
        stale = listOf(Stale("fax", listOf(member)))
        runBlocking { AdminJobRunner.MAINTAIN_GROUPS.run(service, server.apiService, hub, signer, state()) }
        // Reader purposes sorted, then the missing responders group; then the removal.
        assertEquals(
            listOf(
                "create:g-admin",
                "create:g-members",
                "create:g-${SealedConstants.respondersSubject("sms")}",
                "removal:fax",
                "rotationPolicy:g-admin",
                "rotationPolicy:g-members",
            ),
            appended,
        )
        // Each new epoch's own grant went with its link.
        assertTrue(granted.containsAll(listOf("g-admin", "g-members", "fax")))
    }

    // #3949: the crate refuses a group for a purpose the chain has not adopted, and the job
    // signs the first missing one, so asking for it would stop every group after it.
    @Test
    fun `maintain-groups creates only the purposes the chain has adopted`() {
        readerPurposes = mapOf("shift-availability" to listOf("shifts:read-availability"), "shift-overrides" to listOf("shifts:manage-overrides"))
        runBlocking { AdminJobRunner.MAINTAIN_GROUPS.run(service, server.apiService, hub, signer, state()) }
        assertEquals(listOf("create:g-shift-overrides"), appended)
        // The chain adopts version 2: the next run creates the group it was missing.
        chainCatalog = 2
        runBlocking { AdminJobRunner.MAINTAIN_GROUPS.run(service, server.apiService, hub, signer, state()) }
        assertEquals(listOf("create:g-shift-overrides", "create:g-shift-availability"), appended)
    }

    @Test
    fun `a set-up hub with nothing pending signs nothing, and its schedules are declared once`() {
        readerPurposes = mapOf("admin" to listOf("settings:manage"))
        purposeSubjects += "admin"
        rotations["g-admin"] = 7
        runBlocking { AdminJobRunner.MAINTAIN_GROUPS.run(service, server.apiService, hub, signer, state()) }
        assertEquals(emptyList<String>(), appended)
    }

    // #3729 rules 2 and 3: the crate judges an epoch no current member's device holds
    // from the server's grant index, and that rotation signs `restore`, never a reason
    // this app picks.
    @Test
    fun `a group a restore left unheld is judged from the grant index and rotated with restore`() {
        granted += "members"
        unheld = listOf("members")
        val link = runBlocking { service.groupKeys.nextRemovalEpochLink(hub, org.llamenos.protocol.ChainHead("h", 1)) }
        assertEquals("restore", link?.jsonObject?.getValue("link")?.jsonObject?.string("reason"))
        assertEquals(
            "the crate is given the server's grant index",
            listOf("""[{"group":"members","epoch":2,"rkeyId":"rk-members"}]"""),
            pendingAskedWith.map { it.toString() },
        )
    }

    @Test
    fun `a scheduled group rotates once its period has passed since this device first saw the epoch`() {
        purposeSubjects += "admin"
        rotations["g-admin"] = 7
        val day = 24L * 60 * 60 * 1000
        val t0 = 1_000_000L
        val keys = service.groupKeys
        // The first sighting starts the clock; nothing is due before the period passes.
        assertEquals(null, keys.scheduledRotationDue(hub, state(), t0))
        assertEquals(null, keys.scheduledRotationDue(hub, state(), t0 + 7 * day - 1))
        assertEquals("g-admin", keys.scheduledRotationDue(hub, state(), t0 + 7 * day))
        val link = runBlocking { keys.nextGroupEpochLink(hub, state(), org.llamenos.protocol.ChainHead("h", 1), emptyList(), t0 + 7 * day) }
        assertEquals("schedule", link?.jsonObject?.getValue("link")?.jsonObject?.string("reason"))
    }

    @Test
    fun `rewrap-stale-headers moves each stale header to its own group's current epoch, and leaves one it cannot open`() {
        staleHeaders = listOf("grp1", "unheld", "grp2")
        runBlocking { AdminJobRunner.REWRAP_STALE_HEADERS.run(service, server.apiService, hub, signer, state()) }
        assertEquals(listOf("d-grp1@1->2", "d-grp2@1->2"), rewrapped)
        // The one left behind is stated for the admin, not dropped (invariant 4).
        assertEquals(1, service.groupKeys.pendingWork.value[hub]?.rewrapPending)
    }

    // #3247 review: a mobile-only hub's admin is told who could not be granted, which
    // groups await a rotation and what is still to be re-wrapped — desktop's admin lines.
    @Test
    fun `the grant job states every member it could not grant, and drops one reached since`() {
        unreachable = listOf(member to "no_device_key", "" to "escrow_rotated", "c".repeat(64) to "grant_rkey_inactive")
        runBlocking { AdminJobRunner.GRANT_PENDING_EPOCHS.run(service, server.apiService, hub, signer, state()) }
        val work = service.groupKeys.pendingWork.value.getValue(hub)
        assertEquals(listOf(member, "", "c".repeat(64)), work.unreachable.map { it.user })
        assertEquals(
            org.llamenos.hotline.ui.hubs.GroupKeysNotice.AdminWork(
                waitingMembers = 1, escrowRotated = 1, refused = 1, refusedCodes = listOf("grant_rkey_inactive"),
                rotationPending = 0, rewrapPending = 0,
            ),
            org.llamenos.hotline.ui.hubs.GroupKeysNotice.adminWork(hub, service.groupKeys.pendingWork.value),
        )
        unreachable = emptyList()
        runBlocking { AdminJobRunner.GRANT_PENDING_EPOCHS.run(service, server.apiService, hub, signer, state()) }
        assertEquals(emptyList<GroupKeysService.Unreachable>(), service.groupKeys.pendingWork.value.getValue(hub).unreachable)
        assertEquals(null, org.llamenos.hotline.ui.hubs.GroupKeysNotice.adminWork(hub, service.groupKeys.pendingWork.value))
    }

    @Test
    fun `a rotation the admin could not finish is shown as pending until it lands`() {
        memberBundles = listOf("role-volunteer")
        stale = listOf(Stale("members", listOf(member)), Stale("responders", listOf(member)))
        // The revoke lands; the first epoch lands; the second is refused.
        refusedPost = 3
        setBundles(emptyList())
        assertEquals(listOf("responders"), service.groupKeys.pendingWork.value.getValue(hub).rotationPending.map { it.group })
        assertEquals(1, org.llamenos.hotline.ui.hubs.GroupKeysNotice.adminWork(hub, service.groupKeys.pendingWork.value)?.rotationPending)
        // maintain-groups lands it; the notice goes with it.
        runBlocking { AdminJobRunner.MAINTAIN_GROUPS.run(service, server.apiService, hub, signer, state()) }
        assertEquals(emptyList<GroupKeysService.RotationPending>(), service.groupKeys.pendingWork.value.getValue(hub).rotationPending)
    }

    // ── Pending members (#3247) ──

    private fun approve(bundles: List<String>) =
        runBlocking { AdminJobRunner.approve(service, server.apiService, hub, signer, member, bundles) }

    @Test
    fun `no job signs a pending member in, however plain the role - only an admin's approval does`() {
        ownUserGroup = true
        // This device holds every permission of the role, and the role reads nothing special.
        signerPermissions = listOf("hubs:manage-members", "calls:answer")
        bundlePermissions = mapOf("role-volunteer" to listOf("calls:answer"))
        pending = mapOf(member to listOf("role-volunteer"))
        runBlocking { AdminJobRunner(service, server.apiService).run(listOf(hub), signer) }
        assertEquals(emptyList<String>(), grantedUsers)

        val review = runBlocking { AdminJobRunner.review(service, server.apiService, hub) }.single()
        assertEquals(AdminJobRunner.Companion.Decision.Approval(listOf("role-volunteer")), review.decision)
        assertEquals(listOf(signer), review.inviters)

        approve(listOf("role-volunteer"))
        assertEquals(listOf(member), grantedUsers)
        assertEquals(listOf("role-volunteer"), grantedBundles)
    }

    @Test
    fun `an approval signs nothing when the role was redefined before the grant is signed`() {
        bundlePermissions = mapOf("role-volunteer" to listOf("calls:answer"))
        pending = mapOf(member to listOf("role-volunteer"))
        onPendingListed = { bundlePermissions = mapOf("role-volunteer" to listOf("calls:answer", "notes:read-all")) }
        assertThrows(AdminJobRunner.Companion.ApprovalChangedException::class.java) { approve(listOf("role-volunteer")) }
        assertEquals(emptyList<String>(), appended)
    }

    @Test
    fun `an approval signs nothing once this device no longer manages roles`() {
        pending = mapOf(member to listOf("role-volunteer"))
        onPendingListed = { signerPermissions = listOf("calls:answer") }
        approve(listOf("role-volunteer"))
        assertEquals(emptyList<String>(), appended)
    }

    @Test
    fun `mobile runs every job desktop runs, in the same order`() {
        assertEquals(
            listOf(
                "revoke-erased-members",
                "maintain-groups",
                "rotate-after-removal",
                "report-unopenable-grant",
                "maintain-own-user-group",
                "grant-pending-epochs",
                "rewrap-stale-headers",
            ),
            AdminJobRunner.DEFAULT_JOBS.map { it.id },
        )
    }

    private fun state(): HubChainState = runBlocking {
        service.load(hub)
        service.verified.value.getValue(hub).state
    }

    /** A hub that does not exist yet: no purpose group on its chain, and the crate's reader purposes. */
    private fun newHub() {
        purposeSubjects.clear()
        readerPurposes = mapOf("admin" to listOf("hubs:manage-members"), "members" to emptyList())
    }

    private val founding = buildJsonObject {
        put("name", JsonPrimitive("New hub"))
        put("timezone", JsonPrimitive("UTC"))
    }

    /** The banner's notice for the hub under test, as [org.llamenos.hotline.ui.hubs.GroupKeysBanner] computes it. */
    private fun notice() = org.llamenos.hotline.ui.hubs.GroupKeysNotice.of(
        hub,
        service.groupKeys.keyAlerts.value,
        service.groupKeys.heldEpochs.value,
        service.groupKeys.awaitingGrants.value,
        service.groupKeys.requiredEpochs.value,
    )

    private val purposeGroupsOfANewHub = listOf("admin", "members") +
        SealedConstants.THREAD_CHANNELS.map { SealedConstants.respondersSubject(it) }

    @Test
    fun `the founder holds every purpose group's first epoch once the hub exists, so no banner says it waits for an admin (#3247 review)`() {
        newHub()
        val founded = runBlocking { service.foundHub(founding) }
        // The create screen closes on this answer: the hub and its policy, and no group yet (#4000).
        assertEquals(hub, founded.id)
        assertEquals(listOf("bundlePolicy"), appended)
        runBlocking { service.createFoundingGroups(founded.id) }

        // The founding policy, then a `create` epoch for every purpose group, each stored with its grants.
        assertEquals(listOf("bundlePolicy") + purposeGroupsOfANewHub.map { "create:g-$it" }, appended)
        // Each group's link was appended with the count the chain held before it, then the progress went.
        val total = purposeGroupsOfANewHub.size
        assertEquals(List(total) { GroupKeysService.FoundingGroupsProgress(it, total) }, foundingProgressAtRotation)
        assertEquals(null, service.groupKeys.pendingWork.value[hub]?.foundingGroups)
        assertEquals(purposeGroupsOfANewHub.map { "g-$it" }, granted)
        // Switching to the hub verifies its chain and loads its keyring.
        runBlocking { service.reload(hub) }
        assertEquals(purposeGroupsOfANewHub.map { "g-$it" }.toSet(), service.groupKeys.heldEpochs.value[hub].orEmpty().map { it.group }.toSet())
        assertEquals(null, notice())
    }

    @Test
    fun `a founding whose groups could not be made still founds the hub, and maintain-groups makes them`() {
        newHub()
        // The bundle policy lands; the first group epoch is refused.
        refusedPost = 2
        runBlocking { service.createFoundingGroups(service.foundHub(founding).id) }
        assertEquals(listOf("bundlePolicy"), appended)
        assertEquals(null, service.groupKeys.pendingWork.value[hub]?.foundingGroups)
        runBlocking { service.reload(hub) }
        // Until a job run makes the groups, the founder is told the setup is unfinished.
        assertEquals(org.llamenos.hotline.ui.hubs.GroupKeysNotice.WaitingForAdmin, notice())

        runBlocking { AdminJobRunner.MAINTAIN_GROUPS.run(service, server.apiService, hub, signer, service.verified.value[hub]?.state ?: state()) }
        assertEquals(purposeGroupsOfANewHub.map { "create:g-$it" }, appended.filter { it.startsWith("create:") })
        assertEquals(null, notice())
    }

    // #3949: a mobile signer signs a server-named bundle set only at the catalogue version
    // the crate pins (founding) or the chain it verified is at (any other write), and a
    // shipped role's set only as this client ships it — as desktop does.

    @Test
    fun `founding refuses bundles expanded at a catalogue the crate's genesis does not pin`() {
        newHub()
        foundingServed = """{"bundles":[${shippedBundle("role-hub-admin", 1)}],"catalogVersion":1}"""
        assertThrows(HubChainService.CatalogMismatchException::class.java) { runBlocking { service.foundHub(founding) } }
        assertEquals(0, hubsCreated)
        assertEquals(emptyList<String>(), appended)
    }

    @Test
    fun `founding refuses a shipped founder role whose set is not the role's own`() {
        newHub()
        foundingServed = """{"bundles":[${shippedBundle("role-hub-admin", crateCatalog, listOf("system:manage-instance"))}],"catalogVersion":$crateCatalog}"""
        assertThrows(HubChainService.NotTheRolesOwnException::class.java) { runBlocking { service.foundHub(founding) } }
        assertEquals(0, hubsCreated)
        assertEquals(emptyList<String>(), appended)
    }

    @Test
    fun `a bundle the server expanded at a catalogue the verified chain is not at is never signed`() {
        signerPermissions = listOf("*")
        // The chain this device verified is at version 1; the server answers at version 2.
        bundlesServed = """{"bundles":[${shippedBundle("role-reporter", 2)}],"catalogVersion":2}"""
        assertThrows(HubChainService.CatalogMismatchException::class.java) { setBundles(listOf("role-reporter")) }
        assertEquals(emptyList<String>(), appended)
    }

    @Test
    fun `a shipped role's bundle carrying more than the role's own set is never signed`() {
        signerPermissions = listOf("*")
        bundlesServed = """{"bundles":[${shippedBundle("role-reporter", 1, listOf("notes:read-all"))}],"catalogVersion":1}"""
        assertThrows(HubChainService.NotTheRolesOwnException::class.java) { setBundles(listOf("role-reporter")) }
        assertEquals(emptyList<String>(), appended)
    }

    @Test
    fun `a shipped role's own set at the verified chain's catalogue is signed`() {
        signerPermissions = listOf("*")
        chainCatalog = 2
        bundlesServed = """{"bundles":[${shippedBundle("role-reporter", 2)}],"catalogVersion":2}"""
        setBundles(listOf("role-reporter"))
        assertEquals("bundlePolicy", appended.firstOrNull())
    }
}

package org.llamenos.hotline.hub

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.llamenos.hotline.ui.hubs.GroupKeysNotice
import org.llamenos.protocol.Header
import org.llamenos.protocol.HeaderHead
import org.llamenos.protocol.HubChainGroup
import org.llamenos.protocol.Sealed
import org.llamenos.protocol.SharedGeneration
import org.llamenos.protocol.SharedGenerationRecord
import org.llamenos.protocol.SharedKind
import org.llamenos.protocol.SharedReason

/**
 * The thread-key rules the Android client decides by (#2961, wire §2.7). They are the
 * same as desktop's `threadReadersFor` / `generationIsFresh` and iOS's `ThreadKeysService`:
 * who a thread is sealed to, and whether a generation still serves them.
 */
class ThreadKeysRulesTest {

    private fun group(kind: SharedKind, subject: String, id: String, epoch: Int) = HubChainGroup(
        epoch = epoch, format = 2, group = id, kind = kind, members = emptyList(),
        pk = "00".repeat(32), reason = SharedReason.Create, subject = subject,
    )

    private val responders = group(SharedKind.Purpose, "perm:conversations:claim-sms", "g-resp", 1)
    private val admins = group(SharedKind.Purpose, "admin", "g-admin", 3)
    private val assignee = group(SharedKind.User, USER, "g-user", 1)
    private val groups = listOf(responders, admins, assignee)

    /** A generation whose signed reader set is its headers' groups, sorted (#4035), unless [signed] names one. */
    private fun generation(signer: String?, vararg to: Pair<String, Long>, signed: List<String>? = null) = SharedGeneration(
        record = SharedGenerationRecord(
            format = 2,
            gen = 2,
            pk = "11".repeat(32),
            thread = "conv-1",
            sig = signer?.let { "22".repeat(64) },
            signer = signer,
            readers = signer?.let { signed ?: to.map { it.first }.sorted() },
        ),
        sealed = Sealed(
            blob = "",
            headers = to.map { (rid, epoch) ->
                Header(ct = "", enc = "", epoch = epoch, head = HeaderHead(hash = "", seq = 1), rid = rid, hk = 1, tier = 0)
            },
            tier = 0,
        ),
    )

    @Test
    fun `a waiting thread is read by the channel's responders and admins, a claimed one by its assignee and admins`() {
        assertEquals(
            listOf(ThreadKeysService.Reader("purpose", "perm:conversations:claim-sms"), ThreadKeysService.Reader("purpose", "admin")),
            ThreadKeysService.threadReaders("sms", null),
        )
        assertEquals(
            listOf(ThreadKeysService.Reader("user", USER), ThreadKeysService.Reader("purpose", "admin")),
            ThreadKeysService.threadReaders("sms", USER),
        )
        // `threadReadersFor` treats an empty assignee as none: the generated rule is that
        // rule, so a host can no longer seal a waiting thread to an empty user group.
        assertEquals(ThreadKeysService.threadReaders("sms", null), ThreadKeysService.threadReaders("sms", ""))
    }

    @Test
    fun `a waiting thread on a channel with no responders group is read by admins alone`() {
        assertEquals(listOf(ThreadKeysService.Reader("purpose", "admin")), ThreadKeysService.threadReaders("telegram", null))
        assertEquals(
            listOf(ThreadKeysService.Reader("user", USER), ThreadKeysService.Reader("purpose", "admin")),
            ThreadKeysService.threadReaders("telegram", USER),
        )
    }

    @Test
    fun `a generation sealed to exactly the rule's groups at their current epochs is fresh`() {
        val readers = ThreadKeysService.threadReaders("sms", USER)
        assertTrue(ThreadKeysService.isFresh(generation("dev", "g-user" to 1L, "g-admin" to 3L), readers, groups))
    }

    @Test
    fun `an unsigned generation is never fresh, as generation 1 is the server's`() {
        val readers = ThreadKeysService.threadReaders("sms", USER)
        assertFalse(ThreadKeysService.isFresh(generation(null, "g-user" to 1L, "g-admin" to 3L), readers, groups))
    }

    @Test
    fun `a claim makes the responders' generation stale`() {
        val readers = ThreadKeysService.threadReaders("sms", USER)
        assertFalse(ThreadKeysService.isFresh(generation("dev", "g-resp" to 1L, "g-admin" to 3L), readers, groups))
    }

    @Test
    fun `a generation whose signer left is stale, and the crate is asked only about one fresh by its headers`() = runBlocking {
        val readers = ThreadKeysService.threadReaders("sms", USER)
        val asked = mutableListOf<Long>()
        val fresh = generation("dev", "g-user" to 1L, "g-admin" to 3L)
        assertTrue(ThreadKeysService.servesReaders(fresh, readers, groups) { asked.add(it.gen.toLong()); true })
        // The signing device was removed, or the signer's role revoked (#3247).
        assertFalse(ThreadKeysService.servesReaders(fresh, readers, groups) { asked.add(it.gen.toLong()); false })
        // Stale by its headers: the crate is not asked.
        assertFalse(ThreadKeysService.servesReaders(generation("dev", "g-resp" to 1L, "g-admin" to 3L), readers, groups) { asked.add(it.gen.toLong()); true })
        assertEquals(listOf(2L, 2L), asked)
    }

    @Test
    fun `a rotation of a reader group makes the generation stale`() {
        val readers = ThreadKeysService.threadReaders("sms", USER)
        // admins rotated from epoch 2 to 3 (a member removed): the old header no longer serves.
        assertFalse(ThreadKeysService.isFresh(generation("dev", "g-user" to 1L, "g-admin" to 2L), readers, groups))
    }

    @Test
    fun `an extra reader makes the generation stale, as the reader set is exact`() {
        val readers = ThreadKeysService.threadReaders("sms", USER)
        assertFalse(
            ThreadKeysService.isFresh(generation("dev", "g-user" to 1L, "g-admin" to 3L, "g-resp" to 1L), readers, groups),
        )
    }

    @Test
    fun `the signed reader set, not the served headers, is compared with the rule`() {
        val readers = ThreadKeysService.threadReaders("sms", USER)
        assertFalse(ThreadKeysService.isFresh(generation("dev", "g-user" to 1L, "g-admin" to 3L, signed = listOf("g-admin")), readers, groups))
        assertFalse(
            ThreadKeysService.isFresh(
                generation("dev", "g-user" to 1L, "g-admin" to 3L, signed = listOf("g-admin", "g-resp", "g-user")),
                readers,
                groups,
            ),
        )
    }

    @Test
    fun `a reader group the chain does not have makes no generation fresh`() {
        val readers = ThreadKeysService.threadReaders("whatsapp", null)
        assertFalse(ThreadKeysService.isFresh(generation("dev", "g-admin" to 3L), readers, groups))
    }

    @Test
    fun `the crate's rejection code is read from a keyring refusal`() {
        val refusal = org.llamenos.hotline.crypto.CryptoException(
            "Keyring refused: v2 rejected (no_held_epoch): no epoch",
            RuntimeException("v2 rejected (no_held_epoch): no epoch"),
        )
        assertEquals("no_held_epoch", ThreadKeysService.rejectionCode(refusal))
    }

    @Test
    fun `a rotation_pending refusal hands a carrier-channel reply to the server, never an app-only one`() {
        val pending = org.llamenos.hotline.crypto.CryptoException(
            "Keyring refused: v2 rejected (rotation_pending): group awaits rotation after a removal",
            RuntimeException("v2 rejected (rotation_pending): group awaits rotation after a removal"),
        )
        for (channel in listOf("sms", "whatsapp", "signal", "rcs")) {
            assertTrue(channel, ThreadKeysService.serverSeals(channel, pending))
        }
        // A web thread's messages exist only in the app: the stall stands.
        assertFalse(ThreadKeysService.serverSeals("web", pending))
        // Any other refusal is not a reason to hand the server the reply.
        val other = org.llamenos.hotline.crypto.CryptoException(
            "Keyring refused: v2 rejected (stale_epoch): no",
            RuntimeException("v2 rejected (stale_epoch): no"),
        )
        assertFalse(ThreadKeysService.serverSeals("sms", other))
    }

    @Test
    fun `the banner shows a refused grant first, waiting only for a loaded hub with no epoch`() {
        val alert = GroupKeysService.KeyAlert(hub = "h", group = "g", epoch = 1, code = "grant_pk_mismatch", detail = "")
        assertEquals(
            GroupKeysNotice.GrantRefused(count = 2, codes = listOf("grant_pk_mismatch")),
            GroupKeysNotice.of("h", mapOf("h" to listOf(alert, alert)), mapOf("h" to emptyList())),
        )
        assertEquals(GroupKeysNotice.WaitingForAdmin, GroupKeysNotice.of("h", emptyMap(), mapOf("h" to emptyList())))
        assertNull("a hub the keyring has not loaded is not a hub without keys", GroupKeysNotice.of("h", emptyMap(), emptyMap()))
        assertNull(GroupKeysNotice.of("h", emptyMap(), mapOf("h" to listOf(GroupKeysService.HeldEpoch("g", 1)))))
    }

    @Test
    fun `an own-group epoch does not hide another required missing grant`() {
        val own = GroupKeysService.HeldEpoch("own", 1)
        val members = GroupKeysService.HeldEpoch("members", 1)
        val held = mapOf("h" to listOf(own))
        val required = mapOf("h" to listOf(own, members))
        assertEquals(GroupKeysNotice.WaitingForAdmin, GroupKeysNotice.of("h", emptyMap(), held, emptyMap(), required))
        assertEquals(GroupKeysNotice.WaitingForAdmin, GroupKeysNotice.waiting("h", held, required))
    }

    @Test
    fun `the banner shows grants awaiting upload after a refused grant and before waiting`() {
        val held = mapOf("h" to listOf(GroupKeysService.HeldEpoch("g", 2)))
        assertEquals(GroupKeysNotice.GrantsPending(groups = 1), GroupKeysNotice.of("h", emptyMap(), held, mapOf("h" to setOf("g"))))
        assertNull("an empty outbox says nothing", GroupKeysNotice.of("h", emptyMap(), held, mapOf("h" to emptySet())))
        val alert = GroupKeysService.KeyAlert(hub = "h", group = "g", epoch = 1, code = "grant_pk_mismatch", detail = "")
        assertEquals(
            GroupKeysNotice.GrantRefused(count = 1, codes = listOf("grant_pk_mismatch")),
            GroupKeysNotice.of("h", mapOf("h" to listOf(alert)), held, mapOf("h" to setOf("g"))),
        )
    }

    @Test
    fun `the erasure notice names what this device revoked, per hub, and nothing otherwise`() {
        val revoked = mapOf("h" to listOf("e".repeat(64)))
        assertEquals(GroupKeysNotice.ErasureRevoked(listOf("e".repeat(64))), GroupKeysNotice.erasure("h", revoked))
        assertNull("another hub's revokes are not this hub's", GroupKeysNotice.erasure("other", revoked))
        assertNull(GroupKeysNotice.erasure("h", mapOf("h" to emptyList())))
        assertEquals("eeeeeeee…", GroupKeysNotice.shortKey("e".repeat(64)))
    }

    private companion object {
        val USER = "ab".repeat(32)
    }
}

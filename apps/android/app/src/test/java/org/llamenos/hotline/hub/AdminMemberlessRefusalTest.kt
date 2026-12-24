package org.llamenos.hotline.hub

import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.crypto.CryptoException
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.ui.hubs.GroupKeysNotice

/**
 * A write refused while the hub's `admin` group has a memberless current epoch (wire spec
 * §5.6, #3725): what counts as that refusal, and what the keyring service and the banner
 * remember of it. The words the user reads are asserted where the refusal is raised, in
 * `ConversationsReplyDeliveryTest`.
 */
class AdminMemberlessRefusalTest {

    private fun service(): GroupKeysService {
        val crypto = mockk<CryptoService>(relaxed = true)
        every { crypto.unlockedState } returns MutableStateFlow(true)
        return GroupKeysService(mockk<ApiService>(relaxed = true), crypto, InMemoryKeyValueStore())
    }

    @Test
    fun `the crate's refusal and the server's are both the memberless refusal`() {
        assertTrue(GroupKeysService.isAdminMemberlessRefusal(CryptoException("v2 rejected (epoch_memberless): epoch 3 of the admin group had no members")))
        assertTrue(GroupKeysService.isAdminMemberlessRefusal(ApiException(400, """{"error":"memberless","code":"epoch_memberless"}""")))
    }

    @Test
    fun `any other failure is not`() {
        assertFalse(GroupKeysService.isAdminMemberlessRefusal(CryptoException("v2 rejected (rotation_pending): group awaits a rotation")))
        assertFalse(GroupKeysService.isAdminMemberlessRefusal(ApiException(500, """{"error":"unavailable"}""")))
        assertFalse(GroupKeysService.isAdminMemberlessRefusal(ApiException(409, """{"error":"stale","code":"stale_epoch"}""")))
    }

    @Test
    fun `a refusal is remembered per hub until the chain moves`() {
        val keys = service()
        keys.noteChainHead("h", 7)
        keys.noteAdminMemberless("h")
        assertEquals(setOf("h"), keys.adminMemberless.value)

        keys.noteChainHead("h", 7)
        assertEquals("a sync that finds the same head changes nothing", setOf("h"), keys.adminMemberless.value)

        keys.noteChainHead("other", 1)
        assertEquals("another hub's chain is not this hub's", setOf("h"), keys.adminMemberless.value)

        keys.noteChainHead("h", 8)
        assertTrue("the first_member rotation moved the head: the notice goes", keys.adminMemberless.value.isEmpty())
    }

    @Test
    fun `locking forgets the refusal`() {
        val keys = service()
        keys.noteAdminMemberless("h")
        assertEquals(setOf("h"), keys.adminMemberless.value)
        keys.reset()
        assertTrue(keys.adminMemberless.value.isEmpty())
    }

    @Test
    fun `the banner shows the no-admin notice only for a hub with a recorded refusal`() {
        assertEquals(GroupKeysNotice.AdminMemberless, GroupKeysNotice.adminMemberless("h", setOf("h")))
        assertNull(GroupKeysNotice.adminMemberless("h", setOf("other")))
        assertNull(GroupKeysNotice.adminMemberless("h", emptySet()))
    }
}

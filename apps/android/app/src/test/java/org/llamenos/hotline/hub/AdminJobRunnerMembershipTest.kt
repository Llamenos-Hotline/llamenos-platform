package org.llamenos.hotline.hub

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.llamenos.protocol.HubChainMember
import org.llamenos.protocol.HubChainState
import org.llamenos.protocol.SharedHead

/**
 * Every member runs `create-own-user-group` and `grant-pending-epochs` (#2961), so a
 * claim or transfer to a mobile-only user has a user group to seal to. Membership is
 * a role grant in the verified chain: a user the chain lists with no bundle (revoked,
 * or still pending) runs neither.
 */
class AdminJobRunnerMembershipTest {
    private fun state(vararg members: HubChainMember) = HubChainState(
        bootstrap = 0, bundles = emptyList(), connectors = emptyList(), founder = "f", groups = emptyList(),
        head = SharedHead(hash = "00", seq = 1), hub = "h", members = members.toList(), rotations = emptyList(),
        userHeads = emptyList(),
    )

    @Test
    fun `a user holding a bundle is a member and runs the member jobs`() {
        assertTrue(AdminJobRunner.isMember(state(HubChainMember(bundles = listOf("volunteer"), permissions = emptyList(), user = "u")), "u"))
    }

    @Test
    fun `a user with no bundle, or not listed, is not a member`() {
        assertFalse(AdminJobRunner.isMember(state(HubChainMember(bundles = emptyList(), permissions = emptyList(), user = "u")), "u"))
        assertFalse(AdminJobRunner.isMember(state(), "u"))
    }
}

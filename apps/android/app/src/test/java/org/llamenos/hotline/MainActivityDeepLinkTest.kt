package org.llamenos.hotline

import android.app.Application
import android.net.Uri
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.ui.DeepLinkDestination
import org.llamenos.hotline.ui.auth.InviteViewModel
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * [MainActivity.parseDeepLink] turns a `llamenos://` URI into a navigation destination.
 * The invite link is the one destination that must survive an app with no account on it,
 * so its parsing is pinned here (#766).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class MainActivityDeepLinkTest {

    private val code = "3f6f8f2c-9f3e-4a2b-b1c1-2d4e6f8091a2"

    @Test
    fun `invite link carries the link as received`() {
        val link = "llamenos://hub-invite?code=$code"
        assertEquals(DeepLinkDestination.HubInvite(link), MainActivity.parseDeepLink(Uri.parse(link)))
    }

    /**
     * #3975: the browser invite page's "Open in app" redirects to this link with the
     * inviter's anchor on it. It reaches the invite field intact, so validating it runs
     * the same hub check and pin as a pasted link instead of trust on first use.
     */
    @Test
    fun `invite link keeps the inviter's anchor for the same validate-then-pin path`() {
        val hash = "c".repeat(64)
        val link = "llamenos://hub-invite?code=$code&anchor=hub-1.7.$hash"
        val destination = MainActivity.parseDeepLink(Uri.parse(link))
        assertEquals(DeepLinkDestination.HubInvite(link), destination)
        val parsed = InviteViewModel.parseInvite((destination as DeepLinkDestination.HubInvite).input)
        assertEquals("hub-1", parsed?.anchor?.hub)
        assertEquals(7, parsed?.anchor?.seq)
        assertEquals(hash, parsed?.anchor?.hash)
        // A repeated anchor is carried as received, and refused when it is parsed.
        val repeated = "$link&anchor=hub-2.9.${"d".repeat(64)}"
        val refused = MainActivity.parseDeepLink(Uri.parse(repeated)) as DeepLinkDestination.HubInvite
        assertNull(InviteViewModel.parseInvite(refused.input))
    }

    @Test
    fun `a malformed invite link still opens onboarding so the error is shown there`() {
        val link = "llamenos://hub-invite?code=invalidcode123"
        assertEquals(DeepLinkDestination.HubInvite(link), MainActivity.parseDeepLink(Uri.parse(link)))
    }

    @Test
    fun `other schemes are not deep links`() {
        assertNull(MainActivity.parseDeepLink(Uri.parse("https://hub.example.org/onboarding?code=$code")))
    }

    @Test
    fun `existing destinations still parse`() {
        assertEquals(DeepLinkDestination.Incidents, MainActivity.parseDeepLink(Uri.parse("llamenos://incidents")))
    }
}

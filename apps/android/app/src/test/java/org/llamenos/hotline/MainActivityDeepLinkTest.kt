package org.llamenos.hotline

import android.app.Application
import android.net.Uri
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.ui.DeepLinkDestination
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

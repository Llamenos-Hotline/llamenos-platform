package org.llamenos.hotline.ui.auth

import org.llamenos.hotline.model.InviteCodeParser
import android.app.Application
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.protocol.InviteAnchor
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * #2120: `parseInvite` runs on every keystroke of the invite field, so it must never
 * throw. A half-typed link (`http:`, `abc:`, `tel:123`) is an *opaque* URI, and
 * `Uri.getQueryParameter` throws `UnsupportedOperationException` on one — that crash
 * killed the app mid-typing on the login screen.
 *
 * Uses Robolectric for the real [android.net.Uri] implementation.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class InviteViewModelParseTest {

    private val code = "3f6f8f2c-9f3e-4a2b-b1c1-2d4e6f8091a2"
    private val link = "https://hub.example.org/enroll?code=$code"

    @Test
    fun `every prefix of a valid invite link parses without throwing`() {
        for (i in 1..link.length) {
            InviteViewModel.parseInvite(link.substring(0, i))
        }
    }

    @Test
    fun `opaque URIs parse to null without throwing`() {
        for (input in listOf("abc:", "tel:123", "mailto:x", "http:", "https:")) {
            assertNull(InviteViewModel.parseInvite(input), "expected null for $input")
        }
    }

    @Test
    fun `bare invite code parses with no hub`() {
        assertEquals(
            InviteViewModel.ParsedInvite(code, hubUrl = null),
            InviteViewModel.parseInvite(code),
        )
    }

    @Test
    fun `full invite link parses with hub url`() {
        assertEquals(
            InviteViewModel.ParsedInvite(code, hubUrl = "https://hub.example.org"),
            InviteViewModel.parseInvite(link),
        )
    }

    @Test
    fun `an invite link carries the inviter's anchor, on both schemes`() {
        val hash = "e".repeat(64)
        val anchor = InviteAnchor(hash = hash, hub = "hub-1", seq = 7)
        for (base in listOf(link, "llamenos://hub-invite?code=$code")) {
            assertEquals(anchor, InviteViewModel.parseInvite("$base&anchor=hub-1.7.$hash")?.anchor)
            // Present but not the shape every client writes, empty or repeated: the link is
            // refused, never redeemed as a bare code (#3975) — as desktop and iOS do.
            for (bad in listOf(
                "anchor=hub-1.0.$hash", "anchor=hub-1.7.${hash.dropLast(1)}", "anchor=hub-1.7", "anchor=Hub.7.$hash",
                "anchor=", "anchor", "anchor=hub-1.7.$hash&anchor=hub-1.7.$hash",
            )) {
                assertNull(InviteViewModel.parseInvite("$base&$bad"), "expected $bad to be refused")
            }
        }
    }

    @Test
    fun `hierarchical link without a code parses to null`() {
        assertNull(InviteViewModel.parseInvite("https://hub.example.org/enroll"))
    }

    // The same link iOS and desktop share (#4312), written and read back.
    @Test
    fun `a shared invite link parses to its code, hub and anchor`() {
        val code = "123e4567-e89b-42d3-a456-426614174000"
        val anchor = InviteAnchor(hash = "a".repeat(64), hub = "hub-a", seq = 7)
        val link = InviteCodeParser.link(code, "https://hub.example.org:8443", anchor)

        assertEquals("https://hub.example.org:8443/onboarding?code=$code&anchor=hub-a.7.${"a".repeat(64)}", link)
        assertEquals(
            InviteViewModel.ParsedInvite(code, "https://hub.example.org:8443", anchor),
            InviteViewModel.parseInvite(link!!),
        )
    }

    @Test
    fun `blank input parses to null`() {
        assertNull(InviteViewModel.parseInvite(""))
        assertNull(InviteViewModel.parseInvite("   "))
    }

    @Test
    fun `hub-invite deep link parses with the code and no hub`() {
        assertEquals(
            InviteViewModel.ParsedInvite(code, hubUrl = null),
            InviteViewModel.parseInvite("llamenos://hub-invite?code=$code"),
        )
    }

    @Test
    fun `hub-invite deep link with the older token parameter parses`() {
        assertEquals(
            InviteViewModel.ParsedInvite(code, hubUrl = null),
            InviteViewModel.parseInvite("llamenos://hub-invite?token=$code"),
        )
    }

    @Test
    fun `hub-invite deep link without a well-formed code is not an invite`() {
        assertNull(InviteViewModel.parseInvite("llamenos://hub-invite"))
        assertNull(InviteViewModel.parseInvite("llamenos://hub-invite?code=invalidcode123"))
    }
}

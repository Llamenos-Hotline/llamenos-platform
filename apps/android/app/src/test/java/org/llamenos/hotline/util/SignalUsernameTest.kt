package org.llamenos.hotline.util

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** What account recovery sends as the member's Signal contact (#4281). */
class SignalUsernameTest {
    @Test
    fun `a username is sent in one spelling, however it is typed`() {
        assertEquals("maria.42", SignalUsername.normalize("maria.42"))
        assertEquals("maria_k.01", SignalUsername.normalize("@Maria_K.01"))
        assertEquals("_ab.123456789", SignalUsername.normalize("  _ab.123456789 "))
    }

    @Test
    fun `a phone number, or anything else that is not a username, is refused`() {
        listOf(
            "", "+15551234567", "15551234567", "+1 (555) 123-4567", "555.1234567",
            "maria", "maria.1", "maria.00", "maria.012", "1maria.42", "ma.42", "@@maria.42",
            "maria@example.org", "maria k.42",
        ).forEach { assertNull(it, SignalUsername.normalize(it)) }
    }
}

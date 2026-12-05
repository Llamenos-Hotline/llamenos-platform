package org.llamenos.hotline.crypto

import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.llamenos.protocol.RecipientEnvelope
import org.llamenos.protocol.SealedShiftField
import org.llamenos.protocol.SharedAdminEnvelope

/**
 * A hub ban's free-text reason is sealed on the device to the hub's admins and opened on the
 * device (#2191). The crate does the cryptography; this pins what Android does around it.
 */
class BanReasonTest {

    private val admin = "a1".repeat(32)
    private val crypto = mockk<CryptoService>()

    private val sealed = SealedShiftField(
        encryptedContent = "00ff",
        envelopes = listOf(SharedAdminEnvelope(ct = "c1".repeat(48), enc = "e1".repeat(32), pubkey = admin)),
    )

    @Test
    fun `a reason is trimmed and sealed to the readers the hub names`() = runTest {
        coEvery { crypto.sealBanReason("Threatening language", listOf(admin)) } returns EncryptedCase(
            ciphertextHex = "00ff",
            envelopes = listOf(RecipientEnvelope(pubkey = admin, enc = "e1".repeat(32), ct = "c1".repeat(48))),
        )

        val wire = BanReason.seal("  Threatening language  ", crypto) { listOf(admin) }

        assertEquals(sealed, wire)
    }

    @Test
    fun `no reason is nothing to seal and asks no readers`() = runTest {
        val wire = BanReason.seal("   ", crypto) { error("an empty reason must not resolve readers") }

        assertNull(wire)
        assertNull(BanReason.open(null, crypto))
    }

    @Test
    fun `a hub with no admin reader refuses the reason`() = runTest {
        val failure = runCatching { BanReason.seal("spam", crypto) { throw NoAdminReaderException() } }
            .exceptionOrNull()

        assertTrue("expected the refusal, got $failure", failure is NoAdminReaderException)
    }

    @Test
    fun `a reason sealed to this device opens as its text`() = runTest {
        coEvery { crypto.openBanReason("00ff", any()) } returns "Threatening language"

        assertEquals(OpenedBanReason.Text("Threatening language"), BanReason.open(sealed, crypto))
        coVerify { crypto.openBanReason("00ff", listOf(RecipientEnvelope(pubkey = admin, enc = "e1".repeat(32), ct = "c1".repeat(48)))) }
    }

    @Test
    fun `a reason with no envelope for this device reads as encrypted, not as nothing`() = runTest {
        coEvery { crypto.openBanReason(any(), any()) } returns null

        assertEquals(OpenedBanReason.Unreadable, BanReason.open(sealed, crypto))
    }

    @Test
    fun `an envelope of ours that will not open reads as encrypted too`() = runTest {
        coEvery { crypto.openBanReason(any(), any()) } throws CryptoException("Ban reason decryption failed")

        assertEquals(OpenedBanReason.Unreadable, BanReason.open(sealed, crypto))
    }
}

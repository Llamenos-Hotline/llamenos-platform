package org.llamenos.hotline.crypto

import org.llamenos.protocol.RecipientEnvelope
import org.llamenos.protocol.SealedShiftField
import org.llamenos.protocol.SharedAdminEnvelope

/** How a ban's sealed reason reads on this device. */
sealed interface OpenedBanReason {
    /** The text the author typed. */
    data class Text(val text: String) : OpenedBanReason

    /** Present, but this device holds no envelope for it (or it does not open). */
    data object Unreadable : OpenedBanReason
}

/**
 * A hub ban's free-text reason (#2191): sealed on this device to the hub's admin
 * readers before it leaves the phone, opened on this device for display.
 *
 * The server stores ciphertext only. A platform-wide ban has no reader set to seal
 * to, so it carries no reason and nothing here applies to it. The wire shape is the
 * shared [SealedShiftField], which codegen emits once for every structurally
 * identical sealed field.
 */
object BanReason {

    /**
     * Seal [text] for the hub's admins, or null when there is no reason to seal.
     *
     * [adminReaders] is `SessionState.adminReaders` for the hub the ban lives in: the
     * call's own hub for a ban on a call, the hub being browsed otherwise.
     *
     * @throws NoAdminReaderException when no admin of the hub could read it; the
     *   caller keeps the input and says why, it never seals to another key.
     */
    suspend fun seal(
        text: String,
        crypto: CryptoService,
        adminReaders: suspend () -> List<String>,
    ): SealedShiftField? {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return null
        val sealed = crypto.sealBanReason(trimmed, adminReaders())
        return SealedShiftField(
            encryptedContent = sealed.ciphertextHex,
            envelopes = sealed.envelopes.map { SharedAdminEnvelope(ct = it.ct, enc = it.enc, pubkey = it.pubkey) },
        )
    }

    /** The reason as this device can show it; null for a ban that has none. */
    suspend fun open(sealed: SealedShiftField?, crypto: CryptoService): OpenedBanReason? {
        if (sealed == null) return null
        val text: String = try {
            crypto.openBanReason(
                sealed.encryptedContent,
                sealed.envelopes.map { RecipientEnvelope(pubkey = it.pubkey, enc = it.enc, ct = it.ct) },
            )
        } catch (_: CryptoException) {
            null
        } ?: return OpenedBanReason.Unreadable
        return if (text.isEmpty()) null else OpenedBanReason.Text(text)
    }
}

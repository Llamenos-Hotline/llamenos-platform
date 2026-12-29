package org.llamenos.hotline

import org.llamenos.hotline.crypto.CryptoService

/** A [CryptoService] whose signing identity is [signingPubkey], without the native library. */
fun signedInAs(signingPubkey: String): CryptoService = CryptoService().also { it.signedInAs(signingPubkey) }

/** Sign this service in as another identity, as a new sign-in does (without the unlocked signal). */
fun CryptoService.signedInAs(signingPubkey: String) =
    setTestKeyState(signingPubkey, "enc-$signingPubkey", "device-$signingPubkey")

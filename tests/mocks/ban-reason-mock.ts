/**
 * The Playwright build's stand-in for `packages/crypto/src/ban_reason.rs` (#2191), behind the
 * `seal_ban_reason_from_state` / `open_ban_reason_from_state` mock commands in `./tauri-core.ts`.
 *
 * Same rule as `./case-record-mock`: the browser has no Rust, so this re-states the crate's
 * construction (label `LABEL_BAN_REASON`, content AAD `UTF-8(label)`, key-wrap AAD
 * `label:key-wrap`) over real RFC 9180 HPKE. Relative imports only — the Playwright runner has no
 * Vite aliases.
 */
import { gcm } from '@noble/ciphers/aes.js'
import { bytesToHex, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { LABEL_BAN_REASON } from '../../packages/shared/crypto-labels'
import { contentAad, keyWrapAad } from '../../packages/shared/envelope-aad'
import { hpkeOpenMock, hpkeSealMock } from './hpke-mock'

export interface BanReasonCiphertextMock {
  encryptedContent: string
  readerEnvelopes: { pubkey: string; enc: string; ct: string }[]
}

/** Mirrors `ban_reason::seal_as_device`. */
export async function sealBanReasonMock(
  plaintext: string,
  readerPubkeys: readonly string[],
  device: { encryptionPubkeyHex: string; signingPubkeyHex: string },
): Promise<BanReasonCiphertextMock> {
  const readers: string[] = []
  for (const pk of [device.encryptionPubkeyHex, ...readerPubkeys]) {
    if (pk.toLowerCase() === device.signingPubkeyHex.toLowerCase()) continue
    if (hexToBytes(pk).length !== 32) throw new Error('ban reason reader pubkey must be a 32-byte X25519 key')
    const normalised = pk.toLowerCase()
    if (!readers.includes(normalised)) readers.push(normalised)
  }
  const key = randomBytes(32)
  const iv = randomBytes(12)
  const ct = gcm(key, iv, contentAad(LABEL_BAN_REASON)).encrypt(utf8ToBytes(plaintext))
  const readerEnvelopes = await Promise.all(readers.map(async (pubkey) => {
    return { pubkey, ...await hpkeSealMock(key, pubkey, LABEL_BAN_REASON, keyWrapAad(LABEL_BAN_REASON)) }
  }))
  return { encryptedContent: bytesToHex(new Uint8Array([...iv, ...ct])), readerEnvelopes }
}

/** Mirrors `ban_reason::open_as_device`: the envelope addressed to the device's X25519 key. */
export async function openBanReasonMock(
  sealed: BanReasonCiphertextMock,
  device: { encryptionPubkeyHex: string },
  encryptionSecretHex: string,
): Promise<string> {
  const ours = sealed.readerEnvelopes.find(e => e.pubkey === device.encryptionPubkeyHex)
  if (!ours) throw new Error('decryption failed')
  const key = await hpkeOpenMock(
    { enc: ours.enc, ct: ours.ct },
    encryptionSecretHex,
    LABEL_BAN_REASON,
    keyWrapAad(LABEL_BAN_REASON),
  )
  const data = hexToBytes(sealed.encryptedContent)
  return new TextDecoder().decode(gcm(key, data.subarray(0, 12), contentAad(LABEL_BAN_REASON)).decrypt(data.subarray(12)))
}

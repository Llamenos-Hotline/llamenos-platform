import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getVerifiedSigchainHead, memberKeyFingerprint } from '@/lib/platform'

/** A key's fingerprint as this device knows it: still being derived, derived, or refused by the crate. */
export type FingerprintState = { kind: 'pending' } | { kind: 'ok'; fingerprint: string } | { kind: 'invalid' }

const PENDING: FingerprintState = { kind: 'pending' }

/**
 * The crate-derived fingerprint of each of `pubkeys` (#3971). A key not yet derived reads
 * `pending`, one the crate refuses reads `invalid`; a caller that signs for a key acts only
 * on `ok` — an admin cannot have compared a number that was never shown.
 */
export function useMemberFingerprints(pubkeys: readonly string[]): (pubkey: string) => FingerprintState {
  const [derived, setDerived] = useState<ReadonlyMap<string, FingerprintState>>(new Map())
  const key = pubkeys.join(',')

  useEffect(() => {
    let cancelled = false
    const wanted = key === '' ? [] : key.split(',')
    setDerived(new Map())
    void Promise.all(wanted.map(pubkey => memberKeyFingerprint(pubkey).then(
      (fingerprint): [string, FingerprintState] => [pubkey, { kind: 'ok', fingerprint }],
      (): [string, FingerprintState] => [pubkey, { kind: 'invalid' }],
    ))).then(entries => { if (!cancelled) setDerived(new Map(entries)) })
    return () => { cancelled = true }
  }, [key])

  return pubkey => derived.get(pubkey) ?? PENDING
}

/**
 * A member's key fingerprint (#3971): six five-digit groups derived in the crate from
 * their Ed25519 signing key. The admin's screen shows it for the key about to be signed
 * for, the member's own device shows it for its own key, and the two people compare.
 * A key the crate refuses is said to be one, never shown as a blank.
 */
export function FingerprintDisplay({ state, hint }: { state: FingerprintState; hint?: string }) {
  const { t } = useTranslation()
  if (state.kind === 'pending') return null
  if (state.kind === 'invalid') {
    return <p data-testid="member-fingerprint-invalid" className="text-xs text-destructive">{t('hubChain.fingerprint.invalid')}</p>
  }
  return (
    <div data-testid="member-fingerprint" data-fingerprint={state.fingerprint} className="space-y-0.5">
      <p className="text-xs text-muted-foreground">
        {t('hubChain.fingerprint.label')}:{' '}
        <span className="font-mono text-sm tracking-wide text-foreground">{state.fingerprint}</span>
      </p>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  )
}

/** The fingerprint of one member's key, derived and shown. */
export function MemberFingerprint({ pubkey, hint }: { pubkey: string; hint?: string }) {
  const fingerprintOf = useMemberFingerprints([pubkey])
  return <FingerprintDisplay state={fingerprintOf(pubkey)} hint={hint} />
}

/**
 * This user's own fingerprint, for the member to read to an admin who is approving them
 * or changing their roles. The key is the identity key of the user sigchain this device
 * last verified as authorising it (`getVerifiedSigchainHead`, written only by this
 * device's own `verify_sigchain` in `user-identity.ts`) — the key an admin's grants seal
 * under — never the server's answer about who this user is: a server that named another
 * key would otherwise have the member read out the number of the key it wants approved.
 * Today that key is also this device's signing key; once a linked device (K-E) holds a
 * key of its own, it is still the user's identity key that the admin fingerprints.
 * Nothing is shown before this device has verified its user's chain.
 */
export function OwnKeyFingerprint({ hint }: { hint?: string }) {
  const [pubkey, setPubkey] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    getVerifiedSigchainHead().then(head => { if (!cancelled) setPubkey(head?.userPubkey ?? null) })
    return () => { cancelled = true }
  }, [])

  return pubkey ? <MemberFingerprint pubkey={pubkey} hint={hint} /> : null
}

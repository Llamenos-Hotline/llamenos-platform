import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getDevicePubkeys, memberKeyFingerprint } from '@/lib/platform'

type Derived = { kind: 'pending' } | { kind: 'ok'; fingerprint: string } | { kind: 'invalid' }

/**
 * A member's key fingerprint (#3971): six five-digit groups derived in the crate from
 * their Ed25519 signing key. The admin's screen shows it for the key about to be signed
 * for, the member's own device shows it for its own key, and the two people compare.
 * A key the crate refuses is said to be one, never shown as a blank.
 */
export function MemberFingerprint({ pubkey, hint }: { pubkey: string; hint?: string }) {
  const { t } = useTranslation()
  const [derived, setDerived] = useState<Derived>({ kind: 'pending' })

  useEffect(() => {
    let cancelled = false
    setDerived({ kind: 'pending' })
    memberKeyFingerprint(pubkey).then(
      fingerprint => { if (!cancelled) setDerived({ kind: 'ok', fingerprint }) },
      () => { if (!cancelled) setDerived({ kind: 'invalid' }) },
    )
    return () => { cancelled = true }
  }, [pubkey])

  if (derived.kind === 'pending') return null
  if (derived.kind === 'invalid') {
    return <p data-testid="member-fingerprint-invalid" className="text-xs text-destructive">{t('hubChain.fingerprint.invalid')}</p>
  }
  return (
    <div data-testid="member-fingerprint" data-fingerprint={derived.fingerprint} className="space-y-0.5">
      <p className="text-xs text-muted-foreground">
        {t('hubChain.fingerprint.label')}:{' '}
        <span className="font-mono text-sm tracking-wide text-foreground">{derived.fingerprint}</span>
      </p>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  )
}

/**
 * This device's own fingerprint, for the member to read to the admin approving them. The
 * key is the one the device holds (`get_device_pubkeys`, from the Rust CryptoState), never
 * the server's answer about who this user is: a server that named another key would
 * otherwise have the member read out the number of the key it wants approved. Nothing is
 * shown while no device key is loaded.
 */
export function OwnKeyFingerprint({ hint }: { hint?: string }) {
  const [pubkey, setPubkey] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    getDevicePubkeys().then(state => { if (!cancelled) setPubkey(state?.signingPubkeyHex ?? null) })
    return () => { cancelled = true }
  }, [])

  return pubkey ? <MemberFingerprint pubkey={pubkey} hint={hint} /> : null
}

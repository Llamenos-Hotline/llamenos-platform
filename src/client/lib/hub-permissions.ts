import { useEffect, useState } from 'react'
import { chainPermissionsFor, hubChainStatus, loadHubChain, onHubChainStatus, type HubChainStatus } from './hub-chain'

/** A failed chain load is retried this many times, backing off linearly. */
const MAX_RETRIES = 4
const RETRY_BASE_MS = 3_000

interface Known {
  /** Whose answers these are — a different account must never inherit them. */
  owner: string
  byHub: Record<string, string[]>
}

/**
 * What `pubkey` may do in a hub, from a chain verdict: the permissions the
 * VERIFIED chain grants them (`chainPermissionsFor`), `['*']` for the founder
 * during the bootstrap, and nothing for a forked, refused or missing chain, or
 * a user the chain does not list (a pending member, #3133).
 */
export function permissionsFromChain(status: HubChainStatus, pubkey: string): string[] {
  if (status.kind !== 'verified') return []
  const granted = chainPermissionsFor(status.verified.state, pubkey)
  if (!granted) return []
  return granted.all ? ['*'] : granted.permissions
}

/**
 * What the signed-in user may do in `hubId`, as the hub's authority CHAIN
 * grants it (#3133) — verified in the crate on this device, never the
 * server's `hub_roles` answer — or `undefined` while that is not yet known.
 *
 * Browsing context only. This feeds what the UI renders for the hub being looked
 * at; nothing about call routing, relay subscriptions or notification handling
 * may read it, because the user is a member of several hubs and must keep
 * receiving from all of them (multi-hub axiom).
 *
 * - Every visit (and `revision`, which the caller bumps when `/auth/me` is
 *   re-read) re-verifies the chain through the one entry point; every later
 *   verdict for the hub — a role link this device appended, the sealing gate's
 *   re-check — updates it.
 * - A failed load keeps whatever was last known and retries a few times. It
 *   never invents an answer: "the fetch failed" says nothing about authority.
 */
export function useHubPermissions(
  pubkey: string | null,
  hubId: string | undefined,
  revision: unknown,
): string[] | undefined {
  const [known, setKnown] = useState<Known | null>(null)

  useEffect(() => {
    if (!pubkey) {
      setKnown(null)
      return
    }
    if (!hubId) return

    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const record = (status: HubChainStatus) => {
      if (cancelled) return
      const permissions = permissionsFromChain(status, pubkey)
      setKnown(k => ({
        owner: pubkey,
        byHub: { ...(k?.owner === pubkey ? k.byHub : {}), [hubId]: permissions },
      }))
    }
    const last = hubChainStatus(hubId)
    if (last) record(last)
    const unsubscribe = onHubChainStatus((changed, status) => {
      if (changed === hubId) record(status)
    })
    const load = (attempt: number) => {
      loadHubChain(hubId).catch(() => {
        if (!cancelled && attempt < MAX_RETRIES) {
          timer = setTimeout(() => load(attempt + 1), RETRY_BASE_MS * (attempt + 1))
        }
      })
    }
    load(0)
    return () => {
      cancelled = true
      unsubscribe()
      if (timer) clearTimeout(timer)
    }
  }, [pubkey, hubId, revision])

  if (!hubId || !pubkey || known?.owner !== pubkey) return undefined
  return known.byHub[hubId]
}

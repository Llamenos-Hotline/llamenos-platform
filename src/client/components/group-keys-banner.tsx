import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { KeyRound } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useConfig } from '@/lib/config'
import {
  dismissErasureRevocations,
  erasureRevocations,
  groupKeyAlerts,
  groupKeysPendingWork,
  heldEpochs,
  keyringLoaded,
  onGroupKeysChange,
  requiredGroupEpochs,
} from '@/lib/group-keys'

/**
 * The active hub's format-2 keyring, as its user needs to see it (#2961):
 *
 * - **refused grants** (A2): a grant this device was handed failed one of the
 *   crate's four checks — shown by its closed code, never skipped silently. The
 *   same notice carries a header that wraps another key than its content commits
 *   to (`header_key_mismatch`, #3674);
 * - **waiting for an admin to finish setup** (Model 5, #1105): this device
 *   lacks any current epoch its verified chain requires, including when it
 *   holds only its own user-group epoch;
 * - for an admin, the jobs' outstanding work: members the pending-grant job
 *   could not reach, epochs the escrow key does not cover, grants the crate
 *   refused, groups whose rotation is pending, new epochs whose grants have
 *   not uploaded yet, headers still to be re-wrapped;
 * - for an admin whose device is re-keying after a removal, that it is — sealing
 *   to those groups waits for it — and, as an alert, a re-key that stopped and
 *   what stopped it, until the rotation lands;
 * - on the admin device that signed them, the members it revoked because the
 *   server reported them erased: who is erased is the server's word, and this
 *   notice is the record of it a server cannot suppress. Shown beside, never
 *   instead of, the notices above, and kept on the device — through a lock or
 *   a restart — until the admin dismisses it.
 *
 * Browsing context only: the keyring itself follows every member hub's chain
 * (`lib/group-keys.ts`), whatever hub is on screen.
 */
export function GroupKeysBanner() {
  const { t } = useTranslation()
  const { currentHubId } = useConfig()
  const [, setVersion] = useState(0)

  useEffect(() => onGroupKeysChange((hubId) => {
    if (hubId === currentHubId) setVersion(v => v + 1)
  }), [currentHubId])

  if (!currentHubId) return null
  const alerts = groupKeyAlerts(currentHubId)
  const held = heldEpochs(currentHubId)
  const required = requiredGroupEpochs(currentHubId)
  const heldKeys = new Set(held.map(h => `${h.group}:${h.epoch}`))
  const missing = required.some(h => !heldKeys.has(`${h.group}:${h.epoch}`))
  const waiting = keyringLoaded(currentHubId) && (required.length === 0 ? held.length === 0 : missing)
  const work = groupKeysPendingWork(currentHubId)
  const ungranted = work?.unreachable ?? []
  const waitingMembers = new Set(ungranted.filter(u => u.reason === 'no_device_key').map(u => u.user))
  const escrowRotated = ungranted.filter(u => u.reason === 'escrow_rotated')
  const refused = ungranted.filter(u => u.reason !== 'no_device_key' && u.reason !== 'escrow_rotated')
  const adminLines = work
    ? [
        waitingMembers.size > 0 ? t('groupKeys.admin.unreachable', { count: waitingMembers.size }) : null,
        escrowRotated.length > 0 ? t('groupKeys.admin.escrowRotated', { count: escrowRotated.length }) : null,
        refused.length > 0 ? t('groupKeys.admin.refused', { count: refused.length, codes: [...new Set(refused.map(u => u.reason))].join(', ') }) : null,
        // While this device re-keys after a removal, that is what the pending
        // rotation IS: say so, rather than a generic "rotation pending".
        work.rekeying.length > 0
          ? t('groupKeys.admin.rekeying', { count: work.rekeying.length })
          : work.rotationPending.length > 0 ? t('groupKeys.admin.rotationPending', { count: work.rotationPending.length }) : null,
        work.grantsPending.length > 0 ? t('groupKeys.admin.grantsPending', { count: work.grantsPending.length }) : null,
        work.rewrapPending > 0 ? t('groupKeys.admin.rewrapPending', { count: work.rewrapPending }) : null,
        work.rewrapLapsed > 0 ? t('groupKeys.admin.rewrapLapsed', { count: work.rewrapLapsed }) : null,
      ].filter((line): line is string => line !== null)
    : []

  const revoked = erasureRevocations(currentHubId)
  const erasureNotice = revoked.length > 0
    ? (
        <div
          role="alert"
          data-testid="group-keys-erasure-revoked"
          className="flex items-start gap-2 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-sm"
        >
          <KeyRound className="mt-0.5 h-4 w-4 shrink-0" />
          <p className="flex-1">{t('groupKeys.admin.erasureRevoked', { count: revoked.length, members: revoked.map(shortKey).join(', ') })}</p>
          <Button variant="ghost" size="sm" data-testid="group-keys-erasure-revoked-dismiss" onClick={() => {
              dismissErasureRevocations(currentHubId).catch((err: unknown) => console.error('[group-keys] dismissing the erasure-revoke notice failed', err))
            }}>
            {t('common.dismiss')}
          </Button>
        </div>
      )
    : null

  const rekeyFailures = work?.rekeyFailures ?? []
  const rekeyFailedNotice = rekeyFailures.length > 0
    ? (
        <div
          role="alert"
          data-testid="group-keys-rekey-failed"
          className="flex items-start gap-2 border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive"
        >
          <KeyRound className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-medium">{t('groupKeys.admin.rekeyFailedTitle', { count: rekeyFailures.length })}</p>
            {rekeyFailures.map(f => (
              <p key={f.user}>{t('groupKeys.admin.rekeyFailedBody', { member: shortKey(f.user), error: f.error })}</p>
            ))}
          </div>
        </div>
      )
    : null

  const waitingNotice = waiting
    ? (
        <div
          role="status"
          data-testid={alerts.length > 0 ? 'group-keys-waiting' : 'group-keys-alert'}
          data-alert-kind="waiting-for-admin"
          className="flex items-start gap-2 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-sm"
        >
          <KeyRound className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-medium">{t('groupKeys.waiting.title')}</p>
            <p>{t('groupKeys.waiting.body')}</p>
          </div>
        </div>
      )
    : null

  const keysNotice = alerts.length > 0
    ? (
        <div
          role="alert"
          data-testid="group-keys-alert"
          data-alert-kind="grant-refused"
          className="flex items-start gap-2 border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive"
        >
          <KeyRound className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-medium">{t('groupKeys.alert.grantRefusedTitle', { count: alerts.length })}</p>
            <p>{t('groupKeys.alert.grantRefusedBody', { codes: [...new Set(alerts.map(a => a.code))].join(', ') })}</p>
          </div>
        </div>
      )
    : adminLines.length > 0
      ? (
          <div
            role="status"
            data-testid="group-keys-alert"
            data-alert-kind="admin-pending"
            className="flex items-start gap-2 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-sm"
          >
            <KeyRound className="mt-0.5 h-4 w-4 shrink-0" />
            <div>{adminLines.map(line => <p key={line}>{line}</p>)}</div>
          </div>
        )
      : null

  if (!erasureNotice && !rekeyFailedNotice && !waitingNotice && !keysNotice) return null
  return (
    <>
      {erasureNotice}
      {rekeyFailedNotice}
      {waitingNotice}
      {keysNotice}
    </>
  )
}

/** A member's pubkey as the notice names it: enough hex to tell members apart. */
function shortKey(pubkey: string): string {
  return `${pubkey.slice(0, 8)}…`
}

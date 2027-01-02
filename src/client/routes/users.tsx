import { createFileRoute, Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { useAuth } from '@/lib/auth'
import { useEffect, useState } from 'react'
import {
  listUsers,
  updateUser,
  deleteUser,
  listInvites,
  getActiveHub,
  revokeInvite,
  type User,
  type InviteCode,
} from '@/lib/api'
import { rolesConferHubAdmin } from '@shared/permissions'
import { loadReadableRoles, type ReadableRole } from '@/lib/role-vocabulary'
import { requestAdminJobs } from '@/lib/admin-jobs'
import { getHubOrigin } from '@/lib/api-config'
import { buildInviteLink } from '@/lib/invite-code'
import { changeMemberBundles, createAnchoredInvite, LastRoleError, setMemberBundles, type MemberBundlesChange } from '@/lib/hub-chain'
import { PendingMembersReview } from '@/components/pending-members-review'
import { CatalogUpgradeReview } from '@/components/catalog-upgrade-review'
import { FoundingReview } from '@/components/founding-review'
import { useToast } from '@/lib/toast'
import { useSensitiveCopy } from '@/lib/use-sensitive-copy'
import { UserPlus, Shield, ShieldCheck, Trash2, Copy, Coffee, Eye, EyeOff, Mail, X } from 'lucide-react'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { PinChallengeDialog } from '@/components/pin-challenge-dialog'
import { usePinChallenge } from '@/lib/use-pin-challenge'
import { Button } from '@/components/ui/button'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Checkbox } from '@/components/ui/checkbox'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { PhoneInput } from '@/components/phone-input'
import { FingerprintDisplay, useMemberFingerprints } from '@/components/member-fingerprint'
import { isDialablePhone } from '@protocol/schemas/common'

export const Route = createFileRoute('/users')({
  component: UsersPage,
})

function maskedPhone(phone: string) {
  if (!phone || phone.length < 6) return phone
  return phone.slice(0, 3) + '\u2022'.repeat(phone.length - 5) + phone.slice(-2)
}

function UsersPage() {
  const { t } = useTranslation()
  const { isAdmin } = useAuth()
  const { toast } = useToast()
  const copy = useSensitiveCopy()
  const [users, setUsers] = useState<User[]>([])
  const [invites, setInvites] = useState<InviteCode[]>([])
  const [roles, setRoles] = useState<ReadableRole[]>([])
  const [showInviteForm, setShowInviteForm] = useState(false)
  const [inviteLink, setInviteLink] = useState<string | null>(null)
  // The invitee and the number the invite will ring, shown in full once at creation so the admin can confirm the country code (#2192).
  const [invitedContact, setInvitedContact] = useState<{ name: string; phone: string } | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    loadData()
  }, [])

  async function loadData() {
    try {
      const [userRes, invRes, readable] = await Promise.all([listUsers(), listInvites(), loadReadableRoles()])
      setUsers(userRes.users)
      setInvites(invRes.invites)
      setRoles(readable)
    } catch {
      toast(t('common.error'), 'error')
    } finally {
      setLoading(false)
    }
  }

  if (!isAdmin) {
    return <div className="text-muted-foreground">{t('common.accessDenied')}</div>
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <UserPlus className="h-6 w-6 text-primary" />
          <h1 data-testid="page-title" className="text-xl font-bold sm:text-2xl">{t('users.title')}</h1>
        </div>
        <div className="flex gap-2">
          {/* The only way to add someone: an invite. The invitee's device makes
              their key and it never leaves it — no admin ever holds a user's
              signing key (#1231). */}
          <Button data-testid="invite-btn" onClick={() => { setShowInviteForm(true); setInviteLink(null); setInvitedContact(null) }}>
            <Mail className="h-4 w-4" />
            {t('users.inviteVolunteer')}
          </Button>
        </div>
      </div>

      {/* Invite link display — on the hub's own address, never the webview origin (#1128) */}
      {inviteLink && (
        <Card className="border-green-400/50 bg-green-50 dark:border-green-600/50 dark:bg-green-950/10">
          <CardContent className="space-y-3">
            <div className="flex items-start gap-2">
              <Mail className="mt-0.5 h-4 w-4 text-green-600 dark:text-green-400" />
              <div>
                <p className="text-sm font-medium text-green-800 dark:text-green-300">{t('users.inviteCreated')}</p>
                {invitedContact && (
                  <p className="mt-0.5 text-xs text-green-700 dark:text-green-300/90">
                    {invitedContact.name} <code data-testid="invite-created-phone" className="font-mono">{invitedContact.phone}</code>
                  </p>
                )}
                <p className="mt-0.5 text-xs text-green-600 dark:text-green-400/80">{t('users.inviteLinkLabel')}</p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <code data-testid="invite-link-code" className="flex-1 break-all rounded-md bg-background px-3 py-2 font-mono text-xs">{inviteLink}</code>
              <Button
                variant="outline"
                size="icon"
                data-testid="copy-invite-link-btn"
                onClick={() => { void copy(inviteLink, t('setup.inviteCopied')) }}
                aria-label={t('a11y.copyToClipboard')}
              >
                <Copy className="h-3.5 w-3.5" />
              </Button>
            </div>
            <Button variant="ghost" size="sm" data-testid="dismiss-invite" onClick={() => { setInviteLink(null); setInvitedContact(null) }}>
              {t('common.close')}
            </Button>
          </CardContent>
        </Card>
      )}

      {/* Invite form */}
      {showInviteForm && (
        <InviteForm
          roles={roles}
          onCreated={(invite) => {
            setInvites(prev => [...prev, invite])
            setInviteLink(buildInviteLink(invite.code, getHubOrigin(), invite.anchor))
            setInvitedContact({ name: invite.name, phone: invite.phone })
            setShowInviteForm(false)
          }}
          onCancel={() => setShowInviteForm(false)}
        />
      )}

      {/* Pending members: every one waits here for an admin's approval (#3142, #3247) */}
      <PendingMembersReview onApproved={() => void loadData()} />

      {/* An interrupted founding whose custom founder role needs a look (#3648) */}
      <FoundingReview />

      {/* A catalogue upgrade the admin job will not sign on its own (#3648) */}
      <CatalogUpgradeReview />

      {/* Pending invites */}
      {invites.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Mail className="h-4 w-4 text-muted-foreground" />
              {t('users.pendingInvites')}
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <div className="divide-y divide-border">
              {invites.map(invite => (
                <div key={invite.code} className="flex items-center justify-between px-4 py-3 sm:px-6">
                  <div>
                    <p className="text-sm font-medium">{invite.name}</p>
                    <p className="text-xs text-muted-foreground">{maskedPhone(invite.phone)}</p>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid="revoke-invite-btn"
                    onClick={async () => {
                      // Optimistic removal — update UI immediately, restore on failure
                      setInvites(prev => prev.filter(i => i.code !== invite.code))
                      try {
                        await revokeInvite(invite.code)
                        toast(t('users.inviteRevoked'), 'success')
                      } catch {
                        // Restore the invite if the API call failed
                        setInvites(prev => [...prev, invite])
                        toast(t('common.error'), 'error')
                      }
                    }}
                    className="text-destructive hover:text-destructive"
                  >
                    <X className="h-3 w-3" />
                    {t('users.revokeInvite')}
                  </Button>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Users list */}
      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="divide-y divide-border">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="flex items-center gap-4 px-6 py-4">
                  <div className="h-8 w-8 animate-pulse rounded-full bg-muted" />
                  <div className="h-4 w-32 animate-pulse rounded bg-muted" />
                  <div className="h-4 w-28 animate-pulse rounded bg-muted" />
                  <div className="h-5 w-16 animate-pulse rounded-full bg-muted" />
                  <div className="h-5 w-14 animate-pulse rounded-full bg-muted" />
                  <div className="ml-auto h-4 w-24 animate-pulse rounded bg-muted" />
                </div>
              ))}
            </div>
          ) : users.length === 0 ? (
            <div className="p-8 text-center text-muted-foreground">{t('common.noData')}</div>
          ) : (
            <div data-testid="volunteer-list" className="divide-y divide-border">
              {users.map(user => (
                <UserRow
                  key={user.pubkey}
                  user={user}
                  roles={roles}
                  onUpdate={(updated) => {
                    setUsers(prev => prev.map(u => u.pubkey === updated.pubkey ? updated : u))
                  }}
                  onDelete={() => {
                    setUsers(prev => prev.filter(u => u.pubkey !== user.pubkey))
                  }}
                />
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

function InviteForm({ roles, onCreated, onCancel }: {
  roles: ReadableRole[]
  onCreated: (invite: InviteCode) => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  const { toast } = useToast()
  const { publicKey } = useAuth()
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [roleId, setRoleId] = useState('')
  const [saving, setSaving] = useState(false)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!isDialablePhone(phone)) {
      toast(t('users.invalidPhone'), 'error')
      return
    }
    setSaving(true)
    try {
      if (!publicKey) throw new Error('device key locked')
      onCreated(await createAnchoredInvite(publicKey, { name, phone, roleIds: roleId ? [roleId] : undefined }))
      toast(t('users.inviteCreated'), 'success')
    } catch (err) {
      // The toast cannot say what went wrong (a locked key, a chain the hub moved
      // under us, the server's refusal); the console can.
      console.error('[users] creating the invite failed', err)
      toast(t('common.error'), 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Mail className="h-4 w-4 text-muted-foreground" />
          {t('users.inviteVolunteer')}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="invite-name">{t('users.name')}</Label>
              <Input
                id="invite-name"
                data-testid="invite-name-input"
                value={name}
                onChange={e => setName(e.target.value)}
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="invite-phone">{t('users.phone')}</Label>
              <PhoneInput
                id="invite-phone"
                testId="invite-phone-input"
                dialable
                value={phone}
                onChange={setPhone}
                required
              />
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="invite-role">{t('users.role')}</Label>
            <Select value={roleId} onValueChange={setRoleId}>
              <SelectTrigger id="invite-role" data-testid="user-form-role-select">
                <SelectValue placeholder={t('users.roleHubDefault')} />
              </SelectTrigger>
              <SelectContent>
                {roles.map(role => (
                  <SelectItem key={role.id} value={role.id} data-testid="user-form-role-option" data-role-id={role.id}>{role.displayName}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex gap-2">
            <Button type="submit" data-testid="create-invite-btn" disabled={saving}>
              {saving ? t('common.loading') : t('users.createInvite')}
            </Button>
            <Button type="button" variant="outline" onClick={onCancel}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  )
}

function UserRow({ user, roles, onUpdate, onDelete }: {
  user: User
  roles: ReadableRole[]
  onUpdate: (user: User) => void
  onDelete: () => void
}) {
  const { t } = useTranslation()
  const { toast } = useToast()
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [showPhone, setShowPhone] = useState(false)
  const pinChallenge = usePinChallenge()
  const { publicKey } = useAuth()
  // Changing a role signs a grant for this key (#3971), so the role picker waits
  // until the fingerprint the admin compares is on screen.
  const fingerprint = useMemberFingerprints([user.pubkey])(user.pubkey)

  const [showRoles, setShowRoles] = useState(false)
  // The hub in which taking a role away turned out to remove the member: asked about first.
  const [removingFrom, setRemovingFrom] = useState<string | null>(null)

  // A member may hold no role (the hub template named no default), and roles are
  // user-definable permission bundles: "admin" is what the roles grant, never
  // which id or name they carry.
  const heldRoleNames = user.roles.map(id => roles.find(r => r.id === id)?.displayName ?? id)
  const isAdminRole = rolesConferHubAdmin(user.roles, roles)

  async function toggleRole(roleId: string) {
    if (fingerprint.kind !== 'ok') return
    const held = user.roles.includes(roleId)
    setShowRoles(false)
    try {
      // A hub role is a link this device signs on the hub's chain (#3133).
      const hubId = getActiveHub()
      if (!hubId || !publicKey) throw new Error('no hub or device key')
      try {
        rolesChanged(hubId, await changeMemberBundles(hubId, publicKey, user.pubkey,
          bundles => held ? [...bundles].filter(b => b !== roleId) : [...bundles, roleId]))
      } catch (err) {
        if (!(err instanceof LastRoleError)) throw err
        onUpdate({ ...user, roles: [...err.held] })
        setRemovingFrom(hubId)
      }
    } catch {
      toast(t('common.error'), 'error')
    }
  }

  async function removeFromHub() {
    try {
      if (!removingFrom || !publicKey) throw new Error('no hub or device key')
      rolesChanged(removingFrom, await setMemberBundles(removingFrom, publicKey, user.pubkey, []))
    } catch {
      toast(t('common.error'), 'error')
    }
  }

  /** The role change has landed. A revoke's re-key goes on in the hub's queue (`rekeyed`),
      and the jobs, asked of the session's scheduler, pick up whatever it could not. */
  function rolesChanged(hubId: string, { verified }: MemberBundlesChange) {
    onUpdate({ ...user, roles: verified.state.members.find(m => m.user === user.pubkey)?.bundles ?? [] })
    requestAdminJobs([hubId])
  }

  async function toggleActive() {
    try {
      const updated = await updateUser(user.pubkey, { active: !user.active })
      onUpdate(updated)
      const hubId = getActiveHub()
      if (user.active && hubId) requestAdminJobs([hubId])
    } catch {
      toast(t('common.error'), 'error')
    }
  }

  async function handleDelete() {
    try {
      const hubId = getActiveHub()
      if (!hubId || !publicKey) throw new Error('no hub or device key')
      // The account first, while they are still a member: a hub admin may delete
      // only an account in their hub, and the route finds none once the chain has
      // dropped them (#3133 — the revoke-first order answered 404 every time).
      await deleteUser(user.pubkey)
      // Then out of the hub's chain, or the chain would go on listing a deleted
      // account with its bundles.
      // Resolves once the revokes land. The re-key goes on in the hub's queue,
      // and the jobs, asked of the session's scheduler, pick up what it could not.
      await setMemberBundles(hubId, publicKey, user.pubkey, [])
      onDelete()
      requestAdminJobs([hubId])
    } catch {
      toast(t('common.error'), 'error')
    }
  }

  return (
    <div data-testid="volunteer-row" data-volunteer-id={user.pubkey.slice(0, 8)} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4 sm:px-6">
      <div className="flex items-center gap-3 sm:gap-4">
        <Link to="/users/$pubkey" params={{ pubkey: user.pubkey }} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-medium text-primary">
          {user.name.charAt(0).toUpperCase()}
        </Link>
        <div className="min-w-0 flex-1">
          <Link to="/users/$pubkey" params={{ pubkey: user.pubkey }} data-testid="volunteer-row-name-link" className="text-sm font-medium hover:underline">{user.name} <span className="font-mono text-xs text-muted-foreground">({user.pubkey.slice(0, 8)})</span></Link>
          {/* Changing a role signs a grant for this key (#3971): the number to compare first. */}
          <FingerprintDisplay state={fingerprint} hint={t('hubChain.fingerprint.compare')} />
          {user.phone && (
            <p className="flex items-center gap-1 font-mono text-xs text-muted-foreground">
              {showPhone ? user.phone : maskedPhone(user.phone)}
              <button
                onClick={async () => {
                  if (showPhone) {
                    setShowPhone(false)
                  } else {
                    const ok = await pinChallenge.requirePin()
                    if (ok) setShowPhone(true)
                  }
                }}
                className="text-muted-foreground hover:text-foreground"
                data-testid="toggle-phone-visibility"
              >
                {showPhone ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
              </button>
            </p>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
        <Badge data-testid="volunteer-row-role-badge" variant={isAdminRole ? 'default' : 'secondary'}>
          {isAdminRole && <ShieldCheck className="h-3 w-3" />}
          {heldRoleNames.join(', ') || '\u2014'}
        </Badge>
        <button onClick={toggleActive} aria-pressed={user.active}>
          <Badge variant="outline" className={
            user.active
              ? 'border-green-500/50 text-green-700 dark:text-green-400'
              : 'border-red-500/50 text-red-700 dark:text-red-400'
          }>
            {user.active ? t('users.active') : t('users.inactive')}
          </Badge>
        </button>
        {user.onBreak && (
          <Badge variant="outline" className="border-yellow-500/50 text-yellow-700 dark:text-yellow-400">
            <Coffee className="h-3 w-3" />
            {t('dashboard.onBreak')}
          </Badge>
        )}
        <div className="flex items-center gap-1">
          {/* Each role is added or removed on its own (#4311). The last one
              stays: taking it would remove the member, which is not a pick. Where
              the hub's chain finds it was the last one, the dialog below asks. */}
          <Popover open={showRoles} onOpenChange={setShowRoles}>
            <PopoverTrigger asChild>
              <Button data-testid="volunteer-row-role-select" variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs" disabled={fingerprint.kind !== 'ok'} aria-label={t('users.changeRole')}>
                <Shield className="h-3 w-3" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-56 space-y-1 p-2">
              {roles.map(role => (
                <label key={role.id} className="flex items-center gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-accent">
                  <Checkbox
                    data-testid="volunteer-row-role-option"
                    data-role-id={role.id}
                    checked={user.roles.includes(role.id)}
                    disabled={user.roles.length === 1 && user.roles[0] === role.id}
                    onCheckedChange={() => { void toggleRole(role.id) }}
                  />
                  {role.displayName}
                </label>
              ))}
            </PopoverContent>
          </Popover>
          <Button data-testid="volunteer-delete-btn" variant="ghost" size="icon-xs" onClick={() => setShowDeleteConfirm(true)} className="text-destructive hover:text-destructive" aria-label={t('a11y.deleteItem')}>
            <Trash2 className="h-3 w-3" />
          </Button>
        </div>
      </div>

      <ConfirmDialog
        open={showDeleteConfirm}
        onOpenChange={setShowDeleteConfirm}
        title={t('users.removeVolunteer')}
        description={`${user.name} (${maskedPhone(user.phone)})`}
        confirmLabel={t('common.delete')}
        onConfirm={handleDelete}
      />
      <ConfirmDialog
        open={removingFrom !== null}
        onOpenChange={open => { if (!open) setRemovingFrom(null) }}
        title={t('admin.memberRemove')}
        description={t('admin.memberRemoveMessage')}
        confirmLabel={t('admin.memberRemove')}
        onConfirm={removeFromHub}
      />
      <PinChallengeDialog
        open={pinChallenge.isOpen}
        error={pinChallenge.error}
        lockoutMessage={pinChallenge.lockoutMessage}
        onComplete={pinChallenge.handleComplete}
        onCancel={pinChallenge.handleCancel}
      />
    </div>
  )
}

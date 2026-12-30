import { describe, it, expect, vi } from 'vitest'
import { getTableName, type Table } from 'drizzle-orm'
import { IdentityService } from '../../services/identity'
import { ServiceError } from '../../services/service-error'
import { cacheChainRolesOfRegistrant } from '../../services/hub-chain'
import { storedInvite } from '../helpers/signed-invite'
import { openUserName, openUserPhone, sealInviteContact, sealUserName } from '../../lib/crypto'

// Deriving a registrant's cached hub roles from the verified chains (#3133) is
// covered against real PostgreSQL in integration-bun/hub-chain-append.test.ts;
// here it is the call createUser must make inside its transaction.
// Whether a key was erased is read from `erased_actors`, which these table-keyed db stubs do not model;
// the refusal is proved against PostgreSQL in integration-gated/erased-key-creation.test.ts (#4185).
vi.mock('../../services/erased-actors', () => ({ assertKeyNotErased: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../services/hub-chain', () => ({ cacheChainRolesOfRegistrant: vi.fn().mockResolvedValue(undefined) }))

/** SERVER_KEK the service under test seals phones and tokens with (#2181). */
const KEK = 'a'.repeat(64)

// ---------------------------------------------------------------------------
// DB row factory
// ---------------------------------------------------------------------------

function makeUserRow(overrides: Partial<{
  pubkey: string
  nameSealed: string | null
  phoneSealed: string | null
  roles: string[]
  hubRoles: unknown
  active: boolean
  createdAt: Date
  updatedAt: Date
  encryptedSecretKey: string
  transcriptionEnabled: boolean
  spokenLanguages: string[]
  uiLanguage: string
  profileCompleted: boolean
  onBreak: boolean
  callPreference: string
  supportedMessagingChannels: unknown
  messagingEnabled: boolean
  specializations: string[]
  maxCaseAssignments: number | null
  teamId: string | null
  supervisorPubkey: string | null
}> = {}) {
  return {
    pubkey: 'pk-default',
    nameSealed: sealUserName('Test User', overrides.pubkey ?? 'pk-default', KEK),
    phoneSealed: null,
    roles: ['role-volunteer'],
    hubRoles: [],
    active: true,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    encryptedSecretKey: 'enc-key',
    transcriptionEnabled: true,
    spokenLanguages: ['en'],
    uiLanguage: 'en',
    profileCompleted: false,
    onBreak: false,
    callPreference: 'phone',
    supportedMessagingChannels: null,
    messagingEnabled: null,
    specializations: [],
    maxCaseAssignments: null,
    teamId: null,
    supervisorPubkey: null,
    ...overrides,
  }
}

/** A db that records a plain (non-transactional) update. */
function plainUpdateDb(updatedRow: ReturnType<typeof makeUserRow>) {
  const updateSet = vi.fn()
  const db = {
    update: vi.fn().mockReturnValue({
      set: updateSet.mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([updatedRow]) }),
      }),
    }),
    transaction: vi.fn(),
  }
  return { db, updateSet }
}

/**
 * A db for an update that runs in a transaction because it can take away the
 * super-admin role: it reads the user's row, then who the super-admins are.
 */
function guardedUpdateDb(updatedRow: ReturnType<typeof makeUserRow>, superAdmins: string[]) {
  const updateSet = vi.fn().mockReturnValue({
    where: () => ({ returning: async () => [updatedRow] }),
  })
  const tx = {
    execute: async () => [],
    select: () => ({
      from: () => ({
        where: () => Object.assign(
          Promise.resolve(superAdmins.map(pubkey => ({ pubkey, active: true, status: 'active', hubRoles: [] }))),
          { for: () => ({ limit: async () => [updatedRow] }) },
        ),
      }),
    }),
    update: () => ({ set: updateSet }),
  }
  const db = { transaction: async (run: (t: typeof tx) => Promise<unknown>) => run(tx) }
  return { db, updateSet }
}

function makeInviteRow(overrides: Partial<{
  code: string
  contactSealed: string | null
  roleIds: string[]
  createdBy: string
  createdAt: Date
  expiresAt: Date
  usedAt: Date | null
  usedBy: string | null
  hubId: string | null
  anchorSeq: number | null
  anchorHash: string | null
}> = {}) {
  return {
    code: 'inv-1',
    contactSealed: sealInviteContact({ name: 'Invited Person', phone: '+15559999999' }, overrides.code ?? 'inv-1', KEK),
    roleIds: ['role-volunteer'],
    createdBy: 'admin-pk',
    createdAt: new Date('2026-01-01'),
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    usedAt: null,
    usedBy: null,
    hubId: 'hub-1',
    anchorSeq: 4,
    anchorHash: 'anchor-hash',
    ...overrides,
  }
}

function makeSessionRow(overrides: Partial<{
  token: string
  pubkey: string
  devicePubkey: string | null
  createdAt: Date
  expiresAt: Date
}> = {}) {
  return {
    token: 'session-token-abc',
    pubkey: 'pk-1',
    devicePubkey: 'device-pk-1',
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 8 * 60 * 60 * 1000), // 8h from now
    ...overrides,
  }
}

/**
 * `db.select` for validateSession's one read: the session joined to the
 * revocation time of the device it belongs to (#3945).
 */
function sessionLookup(rows: ReturnType<typeof makeSessionRow>[], deviceRevokedAt: Date | null = null) {
  return vi.fn().mockReturnValue({
    from: vi.fn().mockReturnValue({
      leftJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(rows.map(session => ({ session, deviceRevokedAt }))),
        }),
      }),
    }),
  })
}

// ---------------------------------------------------------------------------
// Admin Bootstrap
// ---------------------------------------------------------------------------

describe('IdentityService — Admin Bootstrap', () => {
  /**
   * The two facts the server asks about, keyed by table: the record that the
   * instance has had an admin (`system_settings`) and the accounts holding
   * role-super-admin (`users`). `recorded` is what writing the record returns:
   * empty when an earlier write already made it.
   */
  function instanceDb(state: { claimedAt?: Date; superAdmins?: string[] }) {
    const adminRows = (state.superAdmins ?? []).map(pubkey => ({ pubkey }))
    const userValues = vi.fn().mockReturnValue({ onConflictDoUpdate: vi.fn().mockResolvedValue(undefined) })
    const recorded = state.claimedAt ? [] : [{ id: 1 }]
    const statements = {
      select: () => ({
        from: (table: Table) => ({
          where: () => getTableName(table) === 'system_settings'
            ? Promise.resolve([{ firstAdminClaimedAt: state.claimedAt ?? null }])
            : { limit: async () => adminRows },
        }),
      }),
      insert: (table: Table) => getTableName(table) === 'system_settings'
        ? { values: () => ({ onConflictDoUpdate: () => ({ returning: async () => recorded }) }) }
        : { values: userValues },
    }
    const db = { ...statements, transaction: async (run: (tx: typeof statements) => Promise<unknown>) => run(statements) }
    return { svc: new IdentityService(db as never, undefined, KEK), userValues }
  }

  describe('hasAdmin', () => {
    it('is false on an instance with no record and no super-admin', async () => {
      expect(await instanceDb({}).svc.hasAdmin()).toEqual({ hasAdmin: false })
    })

    it('stays true from the record when no super-admin is left', async () => {
      expect(await instanceDb({ claimedAt: new Date() }).svc.hasAdmin()).toEqual({ hasAdmin: true })
    })

    it('is true when an account holds role-super-admin and nothing was recorded', async () => {
      expect(await instanceDb({ superAdmins: ['admin-pk'] }).svc.hasAdmin()).toEqual({ hasAdmin: true })
    })
  })

  describe('bootstrapAdmin', () => {
    it('creates the admin on an instance that never had one', async () => {
      const { svc, userValues } = instanceDb({})

      await svc.bootstrapAdmin('new-admin-pk')

      expect(userValues).toHaveBeenCalledTimes(1)
      expect(userValues.mock.calls[0][0]).toMatchObject({ pubkey: 'new-admin-pk', roles: ['role-super-admin'], active: true })
    })

    it.each([
      ['has a record of an admin', { claimedAt: new Date() }],
      ['holds a super-admin account', { superAdmins: ['existing-admin'] }],
    ])('throws 403 and writes no account on an instance that %s', async (_what, state) => {
      const { svc, userValues } = instanceDb(state)

      await expect(svc.bootstrapAdmin('new-pk')).rejects.toThrow('Admin already exists')
      expect(userValues).not.toHaveBeenCalled()
    })
  })
})

// ---------------------------------------------------------------------------
// User CRUD
// ---------------------------------------------------------------------------

/**
 * A db for createUser: the insert returns `returned`, the transaction runs on
 * the db itself, and the re-read after the chain-derived cache write returns
 * the inserted row.
 */
function createUserDb(returned: unknown[], insertValues = vi.fn()) {
  const db: Record<string, unknown> = {
    insert: vi.fn().mockReturnValue({
      values: insertValues.mockReturnValue({
        onConflictDoNothing: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue(returned),
        }),
      }),
    }),
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(returned) }),
      }),
    }),
  }
  db.transaction = vi.fn().mockImplementation(async (fn: (tx: unknown) => unknown) => fn(db))
  return { db, insertValues }
}

describe('IdentityService — User CRUD', () => {
  describe('getUsers', () => {
    it('strips encryptedSecretKey from returned users', async () => {
      const row = makeUserRow({ pubkey: 'pk-1', encryptedSecretKey: 'SENSITIVE' })
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockResolvedValue([row]),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      const result = await svc.getUsers()

      expect(result.users).toHaveLength(1)
      expect(result.users[0].encryptedSecretKey).toBeUndefined()
      expect(result.users[0].pubkey).toBe('pk-1')
    })
  })

  describe('getUser', () => {
    it('returns sanitized user', async () => {
      const row = makeUserRow({ pubkey: 'pk-1' })
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([row]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      const result = await svc.getUser('pk-1')
      expect(result.pubkey).toBe('pk-1')
      expect(result.encryptedSecretKey).toBeUndefined()
    })

    it('throws 404 for unknown pubkey', async () => {
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      await expect(svc.getUser('nonexistent')).rejects.toThrow('Not found')
    })
  })

  describe('getUserInternal', () => {
    it('returns full user with encryptedSecretKey', async () => {
      const row = makeUserRow({ pubkey: 'pk-1', encryptedSecretKey: 'SENSITIVE' })
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([row]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      const result = await svc.getUserInternal('pk-1')
      expect(result).not.toBeNull()
      expect(result!.encryptedSecretKey).toBe('SENSITIVE')
    })

    it('returns null for unknown pubkey', async () => {
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      const result = await svc.getUserInternal('nonexistent')
      expect(result).toBeNull()
    })
  })

  describe('createUser', () => {
    it('creates a user with no role when none is given', async () => {
      const { db, insertValues } = createUserDb([makeUserRow({ pubkey: 'new-pk' })])

      const svc = new IdentityService(db as never, undefined, KEK)
      const { volunteer } = await svc.createUser({
        pubkey: 'new-pk',
        name: 'New User',
        phone: '+15551111111',
        encryptedSecretKey: 'enc',
      })

      expect(volunteer.pubkey).toBe('new-pk')
      // The account's hub roles come from the chains that already name it, in the insert's transaction.
      expect(cacheChainRolesOfRegistrant).toHaveBeenCalledWith(db, 'new-pk')
      const vals = insertValues.mock.calls[0][0]
      // No role is implied (#2233): a default-role id is not the service's to pick.
      expect(vals.roles).toEqual([])
    })

    it('stores the phone sealed to the user (#2181), never in the clear', async () => {
      const { db, insertValues } = createUserDb([makeUserRow({ pubkey: 'new-pk' })])

      const svc = new IdentityService(db as never, undefined, KEK)
      await svc.createUser({ pubkey: 'new-pk', name: 'New User', phone: '+15551111111', encryptedSecretKey: 'enc' })

      const vals = insertValues.mock.calls[0][0]
      expect(vals.phone).toBeUndefined()
      expect(JSON.stringify(vals)).not.toContain('5551111111')
      expect(openUserPhone(vals.phoneSealed, 'new-pk', KEK)).toBe('+15551111111')
      expect(() => openUserPhone(vals.phoneSealed, 'other-pk', KEK)).toThrow()
    })

    it('refuses to store a phone without SERVER_KEK rather than keep it in the clear', async () => {
      const { db, insertValues } = createUserDb([makeUserRow({ pubkey: 'new-pk' })])

      const svc = new IdentityService(db as never)
      await expect(svc.createUser({ pubkey: 'new-pk', name: 'New User', phone: '+15551111111', encryptedSecretKey: 'enc' }))
        .rejects.toMatchObject({ status: 500 })
      expect(insertValues).not.toHaveBeenCalled()
    })

    it('uses provided roleIds', async () => {
      const { db, insertValues } = createUserDb([makeUserRow({ pubkey: 'new-pk', roles: ['role-admin'] })])

      const svc = new IdentityService(db as never, undefined, KEK)
      await svc.createUser({
        pubkey: 'new-pk',
        name: 'Admin User',
        phone: '',
        roleIds: ['role-admin'],
        encryptedSecretKey: 'enc',
      })

      const vals = insertValues.mock.calls[0][0]
      expect(vals.roles).toEqual(['role-admin'])
    })

    it('raises a 409 ServiceError instead of an unhandled DB error when the pubkey already exists', async () => {
      // #1197: demo-mode setup re-creates accounts with fixed pubkeys. The insert
      // must resolve the unique-constraint conflict itself (onConflictDoNothing
      // returns no row) rather than let a raw Postgres error reach app.ts's
      // catch-all 500 handler.
      const { db } = createUserDb([])

      const svc = new IdentityService(db as never, undefined, KEK)
      await expect(svc.createUser({
        pubkey: 'existing-pk',
        name: 'Duplicate',
        phone: '+15551111111',
        encryptedSecretKey: 'enc',
      })).rejects.toMatchObject({ status: 409 })
    })
  })

  describe('updateUser', () => {
    it('clears the stored phone when the call preference leaves the PSTN, whatever else the request says (#2181)', async () => {
      const { db, updateSet } = plainUpdateDb(makeUserRow({ pubkey: 'pk-1' }))
      const svc = new IdentityService(db as never, undefined, KEK)
      await svc.updateUser('pk-1', { callPreference: 'browser', phone: '+15551111111' } as never, true)
      const set = updateSet.mock.calls[0][0]
      expect(set.phoneSealed).toBeNull()
      expect(JSON.stringify(set)).not.toContain('5551111111')
    })

    it('seals a new phone for the user when the preference rings the PSTN (#2181)', async () => {
      const { db, updateSet } = plainUpdateDb(makeUserRow({ pubkey: 'pk-1' }))
      const svc = new IdentityService(db as never, undefined, KEK)
      await svc.updateUser('pk-1', { callPreference: 'both', phone: '+15551111111' } as never, true)
      const set = updateSet.mock.calls[0][0]
      expect(set.phone).toBeUndefined()
      expect(openUserPhone(set.phoneSealed, 'pk-1', KEK)).toBe('+15551111111')
    })

    it('non-admin can only update safe fields', async () => {
      const existingRow = makeUserRow({ pubkey: 'pk-1' })
      const updatedRow = makeUserRow({
        pubkey: 'pk-1',
        nameSealed: sealUserName('New Name', 'pk-1', KEK),
        onBreak: true,
      })

      const updateSet = vi.fn()
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([existingRow]),
            }),
          }),
        }),
        update: vi.fn().mockReturnValue({
          set: updateSet.mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([updatedRow]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      await svc.updateUser(
        'pk-1',
        { name: 'New Name', onBreak: true, roles: ['role-admin'] } as never,
        false, // NOT admin
      )

      const setVals = updateSet.mock.calls[0][0]
      // The name is stored only sealed to the user's row (#2181).
      expect(setVals.displayName).toBeUndefined()
      expect(openUserName(setVals.nameSealed, 'pk-1', KEK)).toBe('New Name')
      expect(setVals.onBreak).toBe(true)
      // roles should NOT be in the update for non-admin
      expect(setVals.roles).toBeUndefined()
    })

    it('never demotes the configured platform admin', async () => {
      const updatedRow = makeUserRow({ pubkey: 'admin-pk', roles: ['role-super-admin'] })
      const { db, updateSet } = plainUpdateDb(updatedRow)

      const svc = new IdentityService(db as never, 'admin-pk', KEK)
      await svc.updateUser('admin-pk', { roles: ['role-volunteer'] } as never, true)

      expect(updateSet.mock.calls[0][0].roles).toEqual(['role-super-admin'])
    })

    it('creates the configured platform admin as super-admin even without explicit roles', async () => {
      const { db, insertValues } = createUserDb([makeUserRow({ pubkey: 'admin-pk', roles: ['role-super-admin'] })])

      const svc = new IdentityService(db as never, 'admin-pk', KEK)
      await svc.createUser({ pubkey: 'admin-pk', name: 'Admin', phone: '', encryptedSecretKey: '' })

      expect(insertValues.mock.calls[0][0].roles).toEqual(['role-super-admin'])
    })

    it('admin can update restricted fields like roles', async () => {
      const updatedRow = makeUserRow({ pubkey: 'pk-1', roles: ['role-admin'] })
      const { db, updateSet } = guardedUpdateDb(updatedRow, ['another-admin'])

      const svc = new IdentityService(db as never, undefined, KEK)
      await svc.updateUser(
        'pk-1',
        { roles: ['role-admin'] } as never,
        true, // IS admin
      )

      const setVals = updateSet.mock.calls[0][0]
      expect(setVals.roles).toEqual(['role-admin'])
    })

    it('refuses to take the role from the only super-admin, and writes nothing', async () => {
      const { db, updateSet } = guardedUpdateDb(makeUserRow({ pubkey: 'pk-1' }), ['pk-1'])

      const svc = new IdentityService(db as never, undefined, KEK)

      await expect(svc.updateUser('pk-1', { roles: ['role-volunteer'] }, true)).rejects.toMatchObject({ status: 409 })
      expect(updateSet).not.toHaveBeenCalled()
    })

    it('never allows overwriting pubkey', async () => {
      const existingRow = makeUserRow({ pubkey: 'pk-1' })
      const updateSet = vi.fn()
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([existingRow]),
            }),
          }),
        }),
        update: vi.fn().mockReturnValue({
          set: updateSet.mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([existingRow]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      await svc.updateUser(
        'pk-1',
        { pubkey: 'evil-pk', name: 'Legit' } as never,
        true,
      )

      const setVals = updateSet.mock.calls[0][0]
      // pubkey should never be in the update set
      expect(setVals.pubkey).toBeUndefined()
      expect(openUserName(setVals.nameSealed, 'pk-1', KEK)).toBe('Legit')
    })

    it('throws 404 when user does not exist', async () => {
      const db = {
        // RACE-11: updateUser now uses UPDATE...RETURNING directly (no prior SELECT)
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      await expect(
        svc.updateUser('nonexistent', { name: 'x' } as never, true),
      ).rejects.toThrow('Not found')
    })

    it('non-admin cannot deactivate a user — throws 403', async () => {
      const existingRow = makeUserRow({ pubkey: 'pk-1', active: true })
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([existingRow]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      await expect(
        svc.updateUser('pk-1', { active: false } as never, false),
      ).rejects.toMatchObject({ status: 403 })
    })
  })
})

// ---------------------------------------------------------------------------
// Invite Codes
// ---------------------------------------------------------------------------

describe('IdentityService — Invites', () => {
  describe('validateInvite', () => {
    it('returns valid for unused, unexpired invite', async () => {
      const invite = makeInviteRow()
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([invite]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      const result = await svc.validateInvite('inv-1')
      expect(result.valid).toBe(true)
      expect(result.name).toBe('Invited Person')
      expect(result.roleIds).toEqual(['role-volunteer'])
      // The invite's hub, so an anchored link naming another hub is refused
      // before the client pins anything (#3975).
      expect(result.hubId).toBe('hub-1')
    })

    it('names no hub for an invite minted without one (#2194)', async () => {
      const invite = makeInviteRow({ hubId: null })
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([invite]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      const result = await svc.validateInvite('inv-1')
      expect(result.valid).toBe(true)
      expect('hubId' in result).toBe(false)
    })

    it('returns not_found for unknown code', async () => {
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      const result = await svc.validateInvite('nonexistent')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('not_found')
    })

    it('returns already_used for redeemed invite', async () => {
      const invite = makeInviteRow({ usedAt: new Date() })
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([invite]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      const result = await svc.validateInvite('inv-1')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('already_used')
      // An invite that cannot be redeemed names no hub.
      expect(result.hubId).toBeUndefined()
    })

    it('returns expired for expired invite', async () => {
      const invite = makeInviteRow({
        expiresAt: new Date('2020-01-01'), // in the past
      })
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([invite]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      const result = await svc.validateInvite('inv-expired')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('expired')
    })
  })

  // The route resolves an empty request to the hub template's default and
  // refuses when that is empty too; these are the writers behind it, called
  // directly as any other caller would. Each db below completes the write when
  // the guard is absent — mutated away, the call RESOLVES and the test fails on
  // the resolution, not on a missing mock.
  describe('an empty role list is refused at the writer', () => {
    it('createInvite refuses to mint an invite that grants no role', async () => {
      const values = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([makeInviteRow({ roleIds: [] })]) })
      const db = { insert: vi.fn().mockReturnValue({ values }) }
      const svc = new IdentityService(db as never, undefined, KEK)

      const attempt = svc.createInvite({
        name: 'Invited Person',
        phone: '+15559999999',
        roleIds: [],
        hubId: 'hub-1',
        anchor: { seq: 4, hash: 'anchor-hash' },
        ...storedInvite('hub-1', [], { seq: 4, hash: 'anchor-hash' }, 'admin-pk'),
        createdBy: 'admin-pk',
      })

      await expect(attempt).rejects.toBeInstanceOf(ServiceError)
      await expect(attempt).rejects.toMatchObject({ status: 400 })
      expect(db.insert).not.toHaveBeenCalled()
    })

    it('redeemInvite refuses to admit a pending member with no bundle, rolling back the claim', async () => {
      // A claimable invite row that grants nothing, redeemed by an
      // already-registered pubkey (the second-hub path: no users insert).
      const pendingInsert = vi.fn().mockReturnValue({ onConflictDoUpdate: vi.fn().mockResolvedValue(undefined) })
      const tx = {
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([makeInviteRow({ roleIds: [] })]),
            }),
          }),
        }),
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              for: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([makeUserRow({ pubkey: 'pk-redeemer' })]) }),
            }),
          }),
        }),
        insert: vi.fn().mockReturnValue({ values: pendingInsert }),
      }
      const db = { transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)) }
      const svc = new IdentityService(db as never, undefined, KEK)

      const attempt = svc.redeemInvite({ code: 'inv-1', pubkey: 'pk-redeemer' })

      await expect(attempt).rejects.toBeInstanceOf(ServiceError)
      await expect(attempt).rejects.toMatchObject({ status: 400 })
      expect(tx.insert).not.toHaveBeenCalled()
    })
  })
})

// ---------------------------------------------------------------------------
// Session Management
// ---------------------------------------------------------------------------

describe('IdentityService — Sessions', () => {
  describe('validateSession', () => {
    it('returns session for valid, fresh token', async () => {
      const session = makeSessionRow()
      const db = {
        select: sessionLookup([session]),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      const result = await svc.validateSession('session-token-abc')
      expect(result.token).toBe('session-token-abc')
      expect(result.pubkey).toBe('pk-1')
      expect(result.devicePubkey).toBe('device-pk-1')
    })

    // #3945: revoking a device ends its sessions, even one the revoke missed.
    it('throws 401 and deletes the session of a revoked device, never renewing it', async () => {
      const deleteFn = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) })
      const db = {
        select: sessionLookup([makeSessionRow({ expiresAt: new Date(Date.now() + 30 * 60 * 1000) })], new Date()),
        delete: deleteFn,
        update: vi.fn(() => { throw new Error('a revoked device\'s session must not be renewed') }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      await expect(svc.validateSession('session-token-abc')).rejects.toThrow('Invalid session')
      expect(deleteFn).toHaveBeenCalled()
    })

    it('throws 401 and deletes a session that names no device', async () => {
      const deleteFn = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) })
      const db = { select: sessionLookup([makeSessionRow({ devicePubkey: null })]), delete: deleteFn }

      const svc = new IdentityService(db as never, undefined, KEK)
      await expect(svc.validateSession('session-token-abc')).rejects.toThrow('Invalid session')
      expect(deleteFn).toHaveBeenCalled()
    })

    it('throws 401 for unknown token', async () => {
      const db = {
        select: sessionLookup([]),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      await expect(svc.validateSession('bad-token')).rejects.toThrow('Invalid session')
    })

    it('throws 401 and deletes expired session', async () => {
      const expired = makeSessionRow({
        expiresAt: new Date('2020-01-01'),
      })
      const deleteFn = vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      })

      const db = {
        select: sessionLookup([expired]),
        delete: deleteFn,
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      // B-M15: token must match the mock row's token for constant-time comparison to pass
      await expect(svc.validateSession('session-token-abc')).rejects.toThrow('Session expired')
      expect(deleteFn).toHaveBeenCalled()
    })

    it('renews session when remaining time < 1 hour, rotating the token', async () => {
      const nearExpiry = makeSessionRow({
        expiresAt: new Date(Date.now() + 30 * 60 * 1000), // 30 min from now
      })
      const rotatedRow = { ...nearExpiry, token: 'rotated-token-hex' }
      // RACE-06: update().set().where().returning() chain
      const updateSet = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([rotatedRow]),
        }),
      })

      const db = {
        select: sessionLookup([nearExpiry]),
        update: vi.fn().mockReturnValue({ set: updateSet }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      // B-M15: token must match the mock row's token for constant-time comparison
      const result = await svc.validateSession('session-token-abc')

      // Session should be renewed with a new expiry
      expect(updateSet).toHaveBeenCalled()
      const updateArgs = updateSet.mock.calls[0][0]
      // The update must include both a new token and a new expiresAt
      expect(updateArgs).toHaveProperty('token')
      expect(updateArgs).toHaveProperty('expiresAt')
      // New expiry should be ~8 hours from now (not 30 min)
      const newExpiry = new Date(result.expiresAt)
      expect(newExpiry.getTime()).toBeGreaterThan(Date.now() + 7 * 60 * 60 * 1000)
      // newToken should be propagated for client rotation
      expect(result.newToken).toBeTruthy()
    })
  })
})

// ---------------------------------------------------------------------------
// WebAuthn Challenges
// ---------------------------------------------------------------------------

describe('IdentityService — WebAuthn Challenges', () => {
  describe('getWebAuthnChallenge', () => {
    it('returns and consumes a valid challenge atomically', async () => {
      const challenge = {
        challengeId: 'ch-1',
        challenge: 'random-challenge-data',
        createdAt: new Date(), // just created
      }
      // Atomic DELETE...WHERE(eq AND gt)...RETURNING succeeds
      const deleteFn = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([challenge]),
        }),
      })

      const db = {
        delete: deleteFn,
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      const result = await svc.getWebAuthnChallenge('ch-1')

      expect(result.challenge).toBe('random-challenge-data')
      expect(deleteFn).toHaveBeenCalled() // consumed atomically
    })

    it('throws 404 for unknown challenge', async () => {
      // Atomic delete returns empty, stale lookup also returns empty
      const deleteFn = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([]),
        }),
      })

      const db = {
        delete: deleteFn,
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      await expect(svc.getWebAuthnChallenge('unknown')).rejects.toThrow('Challenge not found')
    })

    it('throws 410 for expired challenge (>5 min old)', async () => {
      const expired = {
        challengeId: 'ch-expired',
        challenge: 'old-data',
        createdAt: new Date(Date.now() - 10 * 60 * 1000), // 10 min ago
      }
      // Atomic delete returns empty (gt check fails for expired challenge)
      // Then select finds the stale row, and delete cleans it up
      let deleteCallCount = 0
      const deleteFn = vi.fn().mockImplementation(() => {
        deleteCallCount++
        if (deleteCallCount === 1) {
          // First call: atomic consume attempt — returns empty
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([]),
            }),
          }
        }
        // Second call: cleanup of stale row
        return {
          where: vi.fn().mockResolvedValue(undefined),
        }
      })

      const db = {
        delete: deleteFn,
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([expired]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      try {
        await svc.getWebAuthnChallenge('ch-expired')
        expect.unreachable('should have thrown')
      } catch (err) {
        expect(err).toBeInstanceOf(ServiceError)
        expect((err as ServiceError).status).toBe(410)
        expect((err as ServiceError).message).toContain('expired')
      }
    })
  })
})

// ---------------------------------------------------------------------------
// Provisioning Rooms
// ---------------------------------------------------------------------------

describe('IdentityService — Provisioning Rooms', () => {
  describe('getProvisionRoom', () => {
    it('throws 403 for invalid token', async () => {
      const room = {
        roomId: 'room-1',
        token: 'correct-token',
        ephemeralPubkey: 'eph-pk',
        expiresAt: new Date(Date.now() + 60 * 1000),
        encryptedNsec: null,
        primaryPubkey: null,
      }
      // RACE-03: atomic delete returns empty, then select fallback finds room
      const db = {
        delete: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([]),
          }),
        }),
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([room]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      await expect(
        svc.getProvisionRoom('room-1', 'wrong-token'),
      ).rejects.toThrow('Invalid token')
    })

    it('returns expired status for expired room', async () => {
      const room = {
        roomId: 'room-1',
        token: 'correct-token',
        ephemeralPubkey: 'eph-pk',
        expiresAt: new Date('2020-01-01'), // expired
        encryptedNsec: null,
        primaryPubkey: null,
      }
      // RACE-03: atomic delete returns empty (expired), select fallback finds room
      const deleteFn = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([]),
        }),
      })
      const db = {
        delete: deleteFn,
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([room]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      const result = await svc.getProvisionRoom('room-1', 'correct-token')
      expect(result.status).toBe('expired')
    })

    it('returns ready status and consumes room with payload', async () => {
      const room = {
        roomId: 'room-1',
        token: 'correct-token',
        ephemeralPubkey: 'eph-pk',
        expiresAt: new Date(Date.now() + 60 * 1000),
        encryptedNsec: 'enc-nsec-data',
        primaryPubkey: 'primary-pk',
      }
      // RACE-03: atomic delete succeeds — returns the consumed room
      const deleteFn = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([room]),
        }),
      })
      const db = {
        delete: deleteFn,
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      const result = await svc.getProvisionRoom('room-1', 'correct-token')

      expect(result.status).toBe('ready')
      expect(result.encryptedNsec).toBe('enc-nsec-data')
      expect(result.primaryPubkey).toBe('primary-pk')
      expect(deleteFn).toHaveBeenCalled() // consumed atomically
    })

    it('returns waiting status when no payload yet', async () => {
      const room = {
        roomId: 'room-1',
        token: 'correct-token',
        ephemeralPubkey: 'eph-pk',
        expiresAt: new Date(Date.now() + 60 * 1000),
        encryptedNsec: null,
        primaryPubkey: null,
      }
      // RACE-03: atomic delete returns empty (no payload), select fallback finds room
      const db = {
        delete: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([]),
          }),
        }),
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([room]),
            }),
          }),
        }),
      }

      const svc = new IdentityService(db as never, undefined, KEK)
      const result = await svc.getProvisionRoom('room-1', 'correct-token')
      expect(result.status).toBe('waiting')
      expect(result.ephemeralPubkey).toBe('eph-pk')
    })
  })
})

// ---------------------------------------------------------------------------
// Reset safety
// ---------------------------------------------------------------------------

describe('IdentityService — Reset', () => {
  // The one destructive service call in the codebase, and the gate the
  // deployed-target end-to-end suite depends on: its FIRST action is
  // `POST /api/test-reset-no-admin`, which lands here.
  //
  // Until #1604 the gate was `reset(demoMode, environment, demoModeConfirm)` —
  // allowed when `DEMO_MODE=true` AND `DEMO_MODE_CONFIRM=DESTROY_ALL_DATA`, or
  // unconditionally on `ENVIRONMENT=development` with no secret at all. Demo
  // mode is gone, so it now asks `destructiveResetRefusal`
  // (lib/dev-surfaces.ts): the same predicate the whole `/api/test-*` surface
  // uses, per-REQUEST, with `production` refused BEFORE any secret is read.
  //
  // All four directions are asserted, because "it got stricter" is not something
  // a signature change can be trusted to have done on its own:
  //   production + a VALID secret  -> refused
  //   staging    + NO secret       -> refused
  //   staging    + a WRONG secret  -> refused
  //   staging    + the secret      -> allowed
  const SECRET = 'a'.repeat(64)
  const STAGING = { ENVIRONMENT: 'staging', DEV_ROUTES_ENABLED: 'true', DEV_RESET_SECRET: SECRET }

  function mockDb() {
    let txDelete: ReturnType<typeof vi.fn> | undefined
    const transaction = vi.fn().mockImplementation(async (fn: (tx: unknown) => unknown) => {
      txDelete = vi.fn().mockResolvedValue(undefined)
      return fn({ delete: txDelete })
    })
    return { db: { transaction }, transaction, deletes: () => txDelete }
  }

  /**
   * Every identity table the destructive reset wipes, children first. Includes
   * `device_key_claims` (#2496): claims are permanent in real data (no FK to users),
   * so only this wipe — after which no user that named them exists — may clear them.
   */
  const RESET_TABLES = [
    'devices',
    'webauthn_credentials',
    'webauthn_challenges',
    'sessions',
    'auth_nonces',
    'provision_rooms',
    'invite_codes',
    'device_key_claims',
    // The chain is never cascaded away with its user (#3278), so the wipe must clear it before the users.
    'sigchain_links',
    'users',
  ]

  function clearedTables(txDelete: ReturnType<typeof vi.fn> | undefined): string[] {
    expect(txDelete, 'reset must delete inside its transaction').toBeDefined()
    return (txDelete?.mock.calls ?? []).map(([table]) => getTableName(table as Table))
  }

  it('refuses on ENVIRONMENT=production even with a valid secret', async () => {
    const { db, transaction } = mockDb()
    const svc = new IdentityService(db as never, undefined, KEK)
    await expect(
      svc.reset({ ENVIRONMENT: 'production', DEV_ROUTES_ENABLED: 'true', DEV_RESET_SECRET: SECRET }, SECRET),
    ).rejects.toThrow('ENVIRONMENT=production never serves /api/test-*')
    expect(transaction, 'production must refuse BEFORE touching the database').not.toHaveBeenCalled()
  })

  it('refuses on ENVIRONMENT=staging when the request presents no secret', async () => {
    const { db, transaction } = mockDb()
    const svc = new IdentityService(db as never, undefined, KEK)
    await expect(svc.reset(STAGING, undefined)).rejects.toThrow('requires the dev-surface shared secret')
    expect(transaction).not.toHaveBeenCalled()
  })

  it('refuses on ENVIRONMENT=staging when the request presents the wrong secret', async () => {
    const { db, transaction } = mockDb()
    const svc = new IdentityService(db as never, undefined, KEK)
    await expect(svc.reset(STAGING, 'b'.repeat(64))).rejects.toThrow('requires the dev-surface shared secret')
    expect(transaction).not.toHaveBeenCalled()
  })

  it('allows the reset on ENVIRONMENT=staging with the correct secret', async () => {
    const { db, transaction, deletes } = mockDb()
    const svc = new IdentityService(db as never, undefined, KEK)

    await svc.reset(STAGING, SECRET)

    expect(transaction).toHaveBeenCalled()
    expect(clearedTables(deletes())).toEqual(RESET_TABLES)
  })

  it('refuses on ENVIRONMENT=staging when DEV_ROUTES_ENABLED is not set', async () => {
    const { db } = mockDb()
    const svc = new IdentityService(db as never, undefined, KEK)
    await expect(
      svc.reset({ ENVIRONMENT: 'staging', DEV_RESET_SECRET: SECRET }, SECRET),
    ).rejects.toThrow('DEV_ROUTES_ENABLED is not "true"')
  })

  it('allows the reset on ENVIRONMENT=development with the configured secret', async () => {
    const { db, transaction, deletes } = mockDb()
    const svc = new IdentityService(db as never, undefined, KEK)

    await svc.reset({ ENVIRONMENT: 'development', DEV_ROUTES_ENABLED: 'true', DEV_RESET_SECRET: SECRET }, SECRET)

    expect(transaction).toHaveBeenCalled()
    expect(clearedTables(deletes())).toEqual(RESET_TABLES)
  })
})

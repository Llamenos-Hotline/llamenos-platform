import { clearTables } from '../db/reset-tables'
import { eq } from 'drizzle-orm'
import type { Database } from '../db'
import {
  systemSettings,
  hubs as hubsTable,
  hubSettings as hubSettingsTable,
  roles as rolesTable,
  customFieldDefinitions,
  entityTypeDefinitions,
  relationshipTypeDefinitions,
  reportTypeDefinitions,
  ivrAudio,
  rateLimits,
  captchas,
  caseNumberSequences,
} from '../db/schema'
import type { SpamSettings, CallSettings } from '../types'
import type { MessagingConfig, SetupState } from '@shared/types'
import { DEFAULT_MESSAGING_CONFIG } from '@shared/types'
import { IVR_LANGUAGES } from '@shared/languages'
import { DEFAULT_ROLES } from '@shared/permissions'
import { assertRoleChangeKeepsAdmins } from '../lib/hub-admin'
import { destructiveResetRefusal, type DevSurfacesEnv } from '../lib/dev-surfaces'
import { DEFAULT_CALL_SETTINGS } from './call-settings'
import { invalidateRolesCache } from './roles'
import { ServiceError } from './service-error'
import { DEFAULT_SPAM_SETTINGS } from './spam-settings'
import { SINGLETON_ID, getSettings } from './system-settings-row'

/**
 * What an `ensureInit` call seeds: the defaults every deployment needs, plus —
 * on a development server — a completed setup state and enabled messaging.
 */
type InitMode = 'default' | 'development'

/**
 * Seeds the defaults every deployment needs (spam, call and IVR settings, the default roles,
 * and — on a development server — a completed setup state) and wipes/re-seeds them for the
 * secret-gated test reset. Reads and writes the `system_settings` singleton and the `roles` table.
 */
export class SettingsBootstrapService {

  /**
   * Modes already initialised by this process (cleared by `reset`). Tracked per
   * mode, not as one flag: the server initialises defaults at boot, and a later
   * development-mode call must still apply its mode-specific seeding rather
   * than being swallowed as a repeat.
   */
  private initializedModes = new Set<InitMode>()

  constructor(protected db: Database) {}

  /**
   * Seed defaults into empty settings fields and an empty roles table, and
   * bring the seeded roles' permissions to this release's templates (see
   * {@link reconcileDefaultRoles}). Safe on every server boot: settings an
   * operator has set, custom roles, and everything on a seeded role but its
   * permissions are never overwritten.
   */
  async ensureInit(env?: { ENVIRONMENT?: string }): Promise<void> {
    const mode: InitMode = env?.ENVIRONMENT === 'development' ? 'development' : 'default'
    if (this.initializedModes.has(mode)) return
    this.initializedModes.add(mode)

    const row = await getSettings(this.db)
    const spamSettings = row.spamSettings as SpamSettings | null

    // Seed spam settings if empty
    if (!spamSettings || Object.keys(spamSettings).length === 0) {
      await this.db
        .update(systemSettings)
        .set({
          spamSettings: { ...DEFAULT_SPAM_SETTINGS },
        })
        .where(eq(systemSettings.id, SINGLETON_ID))
    }

    // Seed call settings
    const callSettings = row.callSettings as CallSettings | null
    if (!callSettings || Object.keys(callSettings).length === 0) {
      await this.db
        .update(systemSettings)
        .set({
          callSettings: { ...DEFAULT_CALL_SETTINGS },
        })
        .where(eq(systemSettings.id, SINGLETON_ID))
    }

    // Seed IVR languages
    if (!row.ivrLanguages || row.ivrLanguages.length === 0) {
      await this.db
        .update(systemSettings)
        .set({ ivrLanguages: [...IVR_LANGUAGES] })
        .where(eq(systemSettings.id, SINGLETON_ID))
    }

    await this.reconcileDefaultRoles()

    // Development mode: mark setup complete, enable messaging
    if (mode !== 'default') {
      const setupState = row.setupState as SetupState | null
      if (!setupState || !setupState.setupCompleted) {
        await this.db
          .update(systemSettings)
          .set({
            setupState: {
              setupCompleted: true,
              completedSteps: ['welcome', 'telephony', 'channels'],
              pendingChannels: [],
              selectedChannels: ['voice', 'sms', 'signal', 'reports'],
            },
          })
          .where(eq(systemSettings.id, SINGLETON_ID))
      }
      const msgConfig = row.messagingConfig as MessagingConfig | null
      if (!msgConfig || Object.keys(msgConfig).length === 0) {
        await this.db
          .update(systemSettings)
          .set({
            messagingConfig: {
              ...DEFAULT_MESSAGING_CONFIG,
              enabledChannels: ['sms', 'signal'],
            },
          })
          .where(eq(systemSettings.id, SINGLETON_ID))
      }
    }
  }

  /**
   * Seed the default roles into an empty table, and on every later boot bring
   * each stored seeded role's permissions back to its {@link DEFAULT_ROLES}
   * template.
   *
   * A seeded role's permission set is a constant of the release that ships it:
   * no route edits a deployment-wide role (custom roles exist only inside a
   * hub, #2177), so a stored set that differs from the template is an older
   * release's. Seeding only into an empty table meant a permission a release
   * adds to a template never reached an upgraded deployment — a hub admin of a
   * database seeded before #3292 held no `recovery:*`, and every recovery route
   * refused them — and a permission a release removes stayed granted.
   *
   * Only `permissions` are reconciled. Nothing else on a seeded row authorises
   * anything, and a seeded row missing from the table already resolves through
   * DEFAULT_ROLES, so the rest is left as the operator left it.
   *
   * Each change runs under the hub-admin invariant, exactly as a role edit
   * does: one that would leave a hub with no effective admin or role manager
   * stops the boot, naming the role, rather than stranding the hub.
   */
  private async reconcileDefaultRoles(): Promise<void> {
    const stored = await this.db
      .select({ id: rolesTable.id, permissions: rolesTable.permissions })
      .from(rolesTable)

    if (stored.length === 0) {
      // ON CONFLICT DO NOTHING: replicas booting together against a fresh
      // database can both see an empty table.
      const now = new Date()
      for (const r of DEFAULT_ROLES) {
        await this.db.insert(rolesTable).values({
          id: r.id,
          name: r.name,
          slug: r.slug,
          permissions: r.permissions,
          isDefault: r.isDefault,
          isSystem: r.isSystem,
          description: r.description,
          createdAt: now,
          updatedAt: now,
        }).onConflictDoNothing()
      }
      return
    }

    const storedPermissions = new Map(stored.map(r => [r.id, r.permissions]))
    let changed = false
    for (const template of DEFAULT_ROLES) {
      const current = storedPermissions.get(template.id)
      if (current === undefined || samePermissions(current, template.permissions)) continue
      try {
        await this.db.transaction(async (tx) => {
          await assertRoleChangeKeepsAdmins(tx, template.id, template.permissions)
          await tx
            .update(rolesTable)
            .set({ permissions: [...template.permissions], updatedAt: new Date() })
            .where(eq(rolesTable.id, template.id))
        })
      } catch (e) {
        if (!(e instanceof ServiceError)) throw e
        throw new Error(
          `Cannot bring seeded role ${template.id} to this release's permissions: ${e.message}. ` +
          'On the previous release, give that hub an admin holding role-hub-admin, then upgrade again.',
        )
      }
      changed = true
    }
    if (changed) invalidateRolesCache()
  }

  /**
   * Wipe every settings table and re-seed the defaults.
   *
   * Gated by `destructiveResetRefusal` (lib/dev-surfaces.ts) — see
   * `IdentityService.reset` for why that predicate and not the demo flags this
   * used to read.
   */
  async reset(env: DevSurfacesEnv, presentedSecret?: string): Promise<{ ok: true }> {
    const refusal = destructiveResetRefusal(env, presentedSecret)
    if (refusal) throw new ServiceError(403, refusal)

    await this.db.transaction(async (tx) => {
      // Clear all settings tables
      await clearTables(tx, [
        customFieldDefinitions,
        entityTypeDefinitions,
        relationshipTypeDefinitions,
        reportTypeDefinitions,
        ivrAudio,
        rateLimits,
        captchas,
        caseNumberSequences,
        hubSettingsTable,
        hubsTable,
        rolesTable,
        systemSettings,
      ])
    })

    // Invalidate roles cache so concurrent requests don't see stale empty roles
    // between the delete above and the ensureInit re-seed below.
    invalidateRolesCache()

    this.initializedModes.clear()
    await this.ensureInit(env)

    // Invalidate again after re-seeding: a concurrent request may have cached
    // the empty roles table between the delete and ensureInit.
    invalidateRolesCache()

    return { ok: true }
  }
}

/** Equal as stored: same permissions in the template's order. */
function samePermissions(stored: readonly string[], template: readonly string[]): boolean {
  return stored.length === template.length && stored.every((p, i) => p === template[i])
}

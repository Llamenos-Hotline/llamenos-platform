import { eq } from 'drizzle-orm'
import type { Database } from '../db'
import { setupProgress, systemSettings } from '../db/schema'
import {
  SETUP_STEP_IDS,
  type SetupDraft,
  type SetupStepId,
} from '@protocol/schemas/settings'
import { SINGLETON_ID, getSettings } from './system-settings-row'

/** What the whole deployment shares about first-run setup. */
export interface SetupDeployment {
  setupCompleted: boolean
  /** What the admin named the hotline when completing setup; absent until then. */
  hotlineName?: string
  /** The hub completing setup founded; absent until it founds one. */
  foundingHubId?: string
}

/** Which of the providers a channel needs the deployment already has. */
export interface ConfiguredProviders {
  /** The platform voice/SMS provider. */
  telephony: boolean
  whatsapp: boolean
  signal: boolean
}

/** Where one admin is in the wizard, as read from their answers and the deployment's settings. */
export interface SetupProgress {
  completedSteps: SetupStepId[]
  nextStep: SetupStepId
}

/** The last step is where a resume stops: the summary that launches is an explicit act. */
const LAST_STEP: SetupStepId = SETUP_STEP_IDS[SETUP_STEP_IDS.length - 1]

/** The hub URL is optional; if given it must be HTTPS (the wizard's own rule). */
function hubUrlAcceptable(url: string): boolean {
  if (!url.trim()) return true
  try {
    return new URL(url).protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Which wizard steps are done, DERIVED from what exists — never read back from a
 * stored step, which goes stale the moment anything else changes a setting:
 *
 *   identity   the admin's saved answers name the hotline (and any hub URL is HTTPS)
 *   channels   the admin's saved answers choose at least one channel
 *   providers  every provider the chosen channels need is configured in the
 *              deployment — by this admin, another, or outside the wizard
 *   settings   never complete: it holds the quick settings, which are applied when
 *              setup completes, so nothing written yet says they were reviewed
 *
 * `nextStep` is the first step not done, and never goes past the last: launching
 * is the admin's own act.
 */
export function deriveSetupProgress(
  draft: SetupDraft | undefined,
  configured: ConfiguredProviders,
): SetupProgress {
  const completedSteps: SetupStepId[] = []
  const channels = draft?.selectedChannels ?? []

  if (!draft || draft.hotlineName.trim().length === 0 || !hubUrlAcceptable(draft.hubUrl)) {
    return { completedSteps, nextStep: 'identity' }
  }
  completedSteps.push('identity')

  if (channels.length === 0) return { completedSteps, nextStep: 'channels' }
  completedSteps.push('channels')

  const providersInPlace =
    (!(channels.includes('voice') || channels.includes('sms')) || configured.telephony) &&
    (!channels.includes('whatsapp') || configured.whatsapp) &&
    (!channels.includes('signal') || configured.signal)
  if (!providersInPlace) return { completedSteps, nextStep: 'providers' }
  completedSteps.push('providers')

  return { completedSteps, nextStep: LAST_STEP }
}

/**
 * First-run setup: the deployment's own facts (on the `system_settings`
 * singleton) and each admin's wizard answers (`setup_progress`, one row per
 * user, #3522). How far an admin has got is derived (`deriveSetupProgress`);
 * only their answers are stored.
 */
export class SetupStateService {
  constructor(protected db: Database) {}

  async getDeployment(): Promise<SetupDeployment> {
    const row = await getSettings(this.db)
    return {
      setupCompleted: row.setupCompleted,
      ...(row.hotlineName ? { hotlineName: row.hotlineName } : {}),
      ...(row.foundingHubId ? { foundingHubId: row.foundingHubId } : {}),
    }
  }

  /**
   * What this instance calls itself: the name the admin gave the hotline when
   * completing setup, else the deployment's own default. It is the name on the
   * sign-in screen; a hub's callers hear that hub's own name.
   */
  async getHotlineName(deploymentDefault: string | undefined): Promise<string> {
    const { hotlineName } = await this.getDeployment()
    return hotlineName || deploymentDefault || 'Hotline'
  }

  /** Record the hub setup is about to found, so a retry of a failed completion finds it. */
  async recordFoundingHub(hubId: string): Promise<void> {
    await getSettings(this.db)
    await this.db
      .update(systemSettings)
      .set({ foundingHubId: hubId })
      .where(eq(systemSettings.id, SINGLETON_ID))
  }

  /**
   * Setup is done. Every admin's answers are spent with it, so they go too: a
   * wizard resumes only while there is something to resume.
   */
  async completeSetup(facts: { hotlineName?: string; reportsEnabled?: boolean }): Promise<void> {
    await getSettings(this.db)
    await this.db.transaction(async (tx) => {
      await tx
        .update(systemSettings)
        .set({
          setupCompleted: true,
          ...(facts.hotlineName ? { hotlineName: facts.hotlineName } : {}),
          ...(facts.reportsEnabled !== undefined ? { reportsEnabled: facts.reportsEnabled } : {}),
        })
        .where(eq(systemSettings.id, SINGLETON_ID))
      await tx.delete(setupProgress)
    })
  }

  /** The answers one admin has saved; nothing of anyone else's. */
  async getDraft(userPubkey: string): Promise<SetupDraft | undefined> {
    const [row] = await this.db
      .select()
      .from(setupProgress)
      .where(eq(setupProgress.userPubkey, userPubkey))
    return row ? (row.draft as SetupDraft) : undefined
  }

  /** Replace one admin's answers. */
  async saveDraft(userPubkey: string, draft: SetupDraft): Promise<void> {
    await this.db
      .insert(setupProgress)
      .values({ userPubkey, draft })
      .onConflictDoUpdate({
        target: setupProgress.userPubkey,
        set: { draft, updatedAt: new Date() },
      })
  }
}

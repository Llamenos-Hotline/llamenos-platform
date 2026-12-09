import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Database } from '../db'
import { hubs } from '../db/schema'
import { buildOutageDocument } from '../telephony/outage-document'
import { OUTAGE_PATH_PREFIX, PLATFORM_OUTAGE_SCOPE, isExportableScope, outageScope } from '../lib/outage-fallback'
import { createLogger } from '../lib/logger'
import type { IvrSettingsService } from './ivr-settings'
import type { ProviderConfigService } from './provider-config'

const logger = createLogger('services.outage-fallback')

export interface OutageExportResult {
  /** Scopes whose document was written because it was new or had changed. */
  written: string[]
  /** Scopes whose document on disk already matched. */
  unchanged: string[]
  /** Scopes whose directory was removed: a deleted hub, or a provider that has no document. */
  removed: string[]
}

/**
 * Exports each hub's outage document as a static file (#2170).
 *
 * What a caller hears while the app is down has to exist BEFORE it goes down,
 * and on a host that holds nothing worth taking. This writes, under
 * `<exportDir>/outage/<hub id>/`, the one document the hub's provider plays —
 * built by {@link buildOutageDocument} from the hub's enabled IVR languages and
 * nothing else. A relay copies that directory to the fallback host. The files
 * hold no credential, no number and no caller data, so the copy needs no
 * secrecy: that is the property the fallback host is allowed to rely on.
 *
 * It runs on a timer, so a language a hub enables reaches the host within one
 * interval, and nothing about the app has to be up for a stale file to keep
 * answering.
 */
export class OutageFallbackService {
  constructor(
    private readonly db: Database,
    private readonly ivr: IvrSettingsService,
    private readonly providerConfig: ProviderConfigService,
    /** `OUTAGE_EXPORT_DIR`. Unset: nothing is exported. */
    private readonly exportDir: string | undefined,
  ) {}

  get enabled(): boolean {
    return !!this.exportDir
  }

  /** One scope's document: the hub's provider (else the instance-wide one) and the hub's enabled languages. */
  private async documentFor(hubId: string | undefined) {
    const config =
      (hubId ? await this.providerConfig.getHubTelephonyProvider(hubId) : null) ??
      (await this.providerConfig.getTelephonyProvider())
    if (!config?.type) return null
    const { enabledLanguages } = await this.ivr.getIvrLanguages(hubId)
    return buildOutageDocument(config.type, enabledLanguages)
  }

  async exportAll(): Promise<OutageExportResult> {
    const result: OutageExportResult = { written: [], unchanged: [], removed: [] }
    if (!this.exportDir) return result

    const root = join(this.exportDir, OUTAGE_PATH_PREFIX)
    await mkdir(root, { recursive: true })

    const hubRows = await this.db.select({ id: hubs.id }).from(hubs)
    const scopes = [PLATFORM_OUTAGE_SCOPE, ...hubRows.map((h) => outageScope(h.id))]
    const wanted = new Set<string>()

    for (const scope of scopes) {
      if (!isExportableScope(scope)) {
        logger.error('Hub id cannot be a path segment; its outage document is not exported', { scope })
        continue
      }
      const doc = await this.documentFor(scope === PLATFORM_OUTAGE_SCOPE ? undefined : scope)
      if (!doc) continue
      wanted.add(scope)

      const dir = join(root, scope)
      const file = join(dir, doc.fileName)
      const current = await readFile(file, 'utf8').catch(() => null)
      if (current === doc.body) {
        result.unchanged.push(scope)
        continue
      }
      await mkdir(dir, { recursive: true })
      // Write beside the target and rename, so a relay copying mid-write never carries half a document.
      const staged = `${file}.tmp`
      await writeFile(staged, doc.body, 'utf8')
      await rename(staged, file)
      result.written.push(scope)
    }

    for (const entry of await readdir(root)) {
      if (wanted.has(entry)) continue
      await rm(join(root, entry), { recursive: true, force: true })
      result.removed.push(entry)
    }
    return result
  }
}

/**
 * Nothing a SIP client writes may select an endpoint that has no inbound digest
 * auth (#3249, completing #3232).
 *
 * pjsip.conf's `endpoint_identifier_order = username,header` exists because
 * volunteer endpoints are identified by From user and challenge with digest
 * auth. But `username` matches ANY endpoint whose `identify_by` allows it, and
 * Asterisk's default allows it. The trunk endpoint has no inbound auth, so a TLS
 * client writing `From: <sip:trunk@…>` was the carrier: the PBX answered 200 and
 * created `PJSIP/trunk-…` with no header at all.
 *
 * The rule this pins, over EVERY endpoint definition in the tree — the ARI
 * objects createSipTrunk and the registrar write, the static pjsip config, and
 * the Ansible-rendered one: an endpoint without inbound `auth` is identifiable
 * only by the header the edge stamps (or by address, which says nothing here and
 * is allowed only because no identify object ever matches it). `username` and
 * `auth_username` must be excluded. There is no `anonymous` endpoint or
 * identifier anywhere, and a registration never sets `line`, which is a second
 * way to identify the trunk that a client can write into a Request-URI.
 *
 * asterisk-call.e2e.ts measures the same thing against a live stack. These read
 * the source, and they are mutation-proved below: each mutant is a definition the
 * guard must refuse.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { asteriskProvider } from '../../../../apps/worker/services/provider-setup/providers/asterisk'
import { provisionVolunteerEndpoint } from '../../../../apps/worker/telephony/registrar'
import type { TelephonyProviderConfig } from '../../../../packages/shared/types'
import { declareDeploymentAri } from '../../../../apps/worker/__tests__/helpers/deployment-ari'
import { declareDeploymentSipEdge } from '../../../../apps/worker/__tests__/helpers/deployment-sip-edge'

const DEPLOY = path.resolve(__dirname, '../../..')
const DOCKER = path.join(DEPLOY, 'docker')
const ANSIBLE = path.join(DEPLOY, 'ansible')

/** One PJSIP object as written to the PBX: its type, its name and its fields */
interface PjsipObject {
  where: string
  type: string
  name: string
  fields: Record<string, string>
}

// ---- The rule ----

/** The identifiers an auth-less endpoint may be selected by. `username` and `auth_username` are what a client writes. */
const SAFE_IDENTIFIERS = new Set(['header', 'ip'])

/** Every way `objects` lets a client-written value select an endpoint that has no inbound auth */
function identificationViolations(objects: PjsipObject[]): string[] {
  const out: string[] = []
  for (const o of objects) {
    if (/^anonymous$/i.test(o.name)) out.push(`${o.where}: ${o.type} "${o.name}" — there is no anonymous endpoint or section`)
    if (o.type === 'endpoint' && !o.fields.auth) {
      const by = o.fields.identify_by
      if (!by) {
        out.push(`${o.where}: endpoint "${o.name}" has no inbound auth and no identify_by (Asterisk's default includes username)`)
        continue
      }
      for (const id of by.split(',').map((s) => s.trim())) {
        if (!SAFE_IDENTIFIERS.has(id)) out.push(`${o.where}: endpoint "${o.name}" has no inbound auth and identify_by includes ${id || '(empty)'}`)
      }
    }
    if (o.type === 'registration' && /^(yes|true|1|on)$/i.test(o.fields.line ?? '')) {
      out.push(`${o.where}: registration "${o.name}" sets line, a second way to identify the trunk outside the header`)
    }
    if (o.type === 'global' && o.fields.endpoint_identifier_order !== undefined) {
      const order = o.fields.endpoint_identifier_order.split(',').map((s) => s.trim())
      if (order.some((id) => /^anonymous$/i.test(id))) out.push(`${o.where}: endpoint_identifier_order contains anonymous`)
    }
  }
  return out
}

// ---- What the code writes over ARI ----

// The PBX is the deployment's (declareDeploymentAri), not part of any saved config (#1332).
const CREDENTIALS = {}
const ASTERISK_CONFIG = {
  type: 'asterisk',
  phoneNumber: '+15551234567',
  sipDomain: 'pbx.example.org',
} as TelephonyProviderConfig

let written: PjsipObject[]
let restoreAri: () => void
let restoreEdge: () => void

beforeEach(() => {
  restoreAri = declareDeploymentAri()
  restoreEdge = declareDeploymentSipEdge()
  written = []
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const [type, id] = new URL(String(input)).pathname.split('/res_pjsip/')[1].split('/')
    if (init.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { fields: Array<{ attribute: string; value: string }> }
      written.push({
        where: `ARI PUT ${type}/${decodeURIComponent(id)}`,
        type,
        name: decodeURIComponent(id),
        fields: Object.fromEntries(body.fields.map((f) => [f.attribute, f.value])),
      })
    }
    return new Response(init.method === 'DELETE' ? null : '[]', { status: init.method === 'DELETE' ? 204 : 200 })
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  restoreAri()
  restoreEdge()
})

describe('the ARI objects the app writes', () => {
  it('createSipTrunk: an IP-authenticated and a registration trunk are identifiable only by header', async () => {
    for (const request of [
      { domain: 'sip.carrier.example' },
      { domain: 'sip.carrier.example', username: 'acct-1234', password: 'carrier-issued-secret' },
    ]) {
      written = []
      await asteriskProvider.createSipTrunk(CREDENTIALS, request)
      const trunk = written.find((o) => o.type === 'endpoint')
      expect(trunk?.name, 'the scan sees the trunk endpoint (it is not vacuous)').toBe('trunk')
      expect(trunk?.fields.identify_by).toBe('header')
      expect(identificationViolations(written)).toEqual([])
    }
  })

  it('the registrar: a volunteer endpoint has inbound auth, so username may select it', async () => {
    await provisionVolunteerEndpoint(ASTERISK_CONFIG, 'vol_abcdef0123456789', 'endpoint-secret')
    const endpoint = written.find((o) => o.type === 'endpoint')
    expect(endpoint?.fields.auth, 'the scan sees an endpoint with inbound auth').toBe('vol_abcdef0123456789')
    expect(identificationViolations(written)).toEqual([])
  })
})

// ---- What the static config says ----

/** Sections of an Asterisk .conf-style file: `[name]` followed by `key = value` / `key => value` lines */
function parseConf(file: string, text: string): PjsipObject[] {
  const sections: PjsipObject[] = []
  let current: PjsipObject | undefined
  for (const raw of text.split('\n')) {
    const line = raw.replace(/;.*$/, '').trim()
    const header = line.match(/^\[([^\]]+)\](?:\(.*\))?$/)
    if (header) {
      current = { where: `${path.relative(DEPLOY, file)} [${header[1]}]`, type: '', name: header[1], fields: {} }
      sections.push(current)
      continue
    }
    const kv = line.match(/^([A-Za-z_][\w.-]*)\s*=>?\s*(.*)$/)
    if (current && kv) {
      if (kv[1] === 'type') current.type = kv[2].trim()
      else current.fields[kv[1]] = kv[2].trim()
    }
  }
  return sections.filter((s) => s.type !== '')
}

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry)
    if (entry === 'node_modules' || entry === '.git') return []
    return statSync(full).isDirectory() ? walk(full) : [full]
  })

/** The PBX's own config: the static directory, and everything Ansible renders for it. The test carrier's config is a different PBX. */
const PBX_CONFIG_FILES = [
  ...walk(path.join(DOCKER, 'asterisk-config')),
  ...walk(path.join(ANSIBLE, 'roles/llamenos-asterisk')),
  path.join(DOCKER, 'asterisk-entrypoint.sh'),
].filter((f) => /\.(conf|j2|sh)$/.test(f))

const staticObjects = PBX_CONFIG_FILES.flatMap((f) => parseConf(f, readFileSync(f, 'utf8')))

describe('the static and rendered PBX config', () => {
  it('is scanned, and what it holds passes (the scan is not vacuous)', () => {
    const files = PBX_CONFIG_FILES.map((f) => path.relative(DEPLOY, f))
    expect(files).toContain('docker/asterisk-config/pjsip.conf')
    expect(files).toContain('docker/asterisk-config/sorcery.conf')
    const global = staticObjects.find((o) => o.type === 'global' && o.fields.endpoint_identifier_order)
    expect(global?.fields.endpoint_identifier_order).toBe('username,header')
    expect(identificationViolations(staticObjects)).toEqual([])
  })

  it('names no endpoint, aor, identify or section "anonymous" in any PBX config file, comment or not as a section name', () => {
    for (const f of PBX_CONFIG_FILES) {
      expect(readFileSync(f, 'utf8'), path.relative(DEPLOY, f)).not.toMatch(/^\s*\[anonymous\]/im)
      expect(readFileSync(f, 'utf8'), path.relative(DEPLOY, f)).not.toMatch(/^\s*endpoint_identifier_order\s*=.*anonymous/im)
    }
  })
})

// ---- The guard itself, mutation-proved ----

describe('the guard refuses each hole it exists to close', () => {
  const trunkEndpoint = (): PjsipObject => ({
    where: 'mutant',
    type: 'endpoint',
    name: 'trunk',
    fields: { context: 'from-trunk', aors: 'trunk', identify_by: 'header' },
  })

  it('accepts the trunk as it is written', () => {
    expect(identificationViolations([trunkEndpoint()])).toEqual([])
  })

  it('mutation: identify_by dropped from the trunk', () => {
    const trunk = trunkEndpoint()
    delete trunk.fields.identify_by
    expect(identificationViolations([trunk])).toEqual([expect.stringContaining('no identify_by')])
  })

  it('mutation: the trunk is also identifiable by username or auth_username', () => {
    for (const by of ['username,header', 'header,auth_username', 'username']) {
      const trunk = trunkEndpoint()
      trunk.fields.identify_by = by
      expect(identificationViolations([trunk]), by).not.toEqual([])
    }
  })

  it('mutation: `line` restored on the registration', () => {
    const registration: PjsipObject = { where: 'mutant', type: 'registration', name: 'trunk', fields: { line: 'yes', endpoint: 'trunk' } }
    expect(identificationViolations([registration])).toEqual([expect.stringContaining('sets line')])
  })

  it('mutation: an endpoint without inbound auth and without identify_by', () => {
    const stray: PjsipObject = { where: 'mutant', type: 'endpoint', name: 'stray', fields: { context: 'from-trunk' } }
    expect(identificationViolations([stray])).toEqual([expect.stringContaining('no inbound auth')])
  })

  it('mutation: an anonymous endpoint, or anonymous in the identifier order', () => {
    const anonymous: PjsipObject = { where: 'mutant', type: 'endpoint', name: 'anonymous', fields: { auth: 'x' } }
    expect(identificationViolations([anonymous])).toEqual([expect.stringContaining('no anonymous')])
    const order: PjsipObject = { where: 'mutant', type: 'global', name: 'global', fields: { endpoint_identifier_order: 'username,header,anonymous' } }
    expect(identificationViolations([order])).toEqual([expect.stringContaining('contains anonymous')])
  })

  it('does not refuse an endpoint that has inbound auth: username is how a volunteer is found', () => {
    const volunteer: PjsipObject = { where: 'mutant', type: 'endpoint', name: 'vol_x', fields: { auth: 'vol_x', aors: 'vol_x' } }
    expect(identificationViolations([volunteer])).toEqual([])
  })

  it('the static scan sees a mutant in a pjsip.conf section (the parser reaches what it parses)', () => {
    const parsed = parseConf(path.join(DOCKER, 'asterisk-config/pjsip.conf'), '[trunk]\ntype = endpoint\ncontext = from-trunk\n')
    expect(identificationViolations(parsed)).toEqual([expect.stringContaining('no identify_by')])
  })
})

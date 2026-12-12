// @suite: repo
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { ed25519 } from '@noble/curves/ed25519.js'
import { hexToBytes } from '@noble/hashes/utils.js'
import { buildAuthMessage } from '@shared/auth-message'
import type { HubChainLink } from '@protocol/schemas/hub-chain'
import type { SigchainLinkRecord } from '@protocol/schemas/sigchain'
import { ADMIN_SEED, authHeaders, seedHexToPubkey } from '../api-helpers'

const adminPubkey = seedHexToPubkey(ADMIN_SEED)
const founderBundles = [
  { bundle: 'role-hub-admin', permissions: ['hub:manage'] },
  { bundle: 'role-volunteer', permissions: ['calls:answer'] },
]

interface RecordedCall {
  method: string
  path: string
  body?: unknown
}

interface CreatedHubBody {
  id: string
  name: string
  genesis: HubChainLink
}

type GenesisBody = HubChainLink['body'] & {
  members: Array<{ user: string; bundles: string[] }>
}

type BundlePolicyLink = HubChainLink & {
  body: HubChainLink['body'] & {
    type: 'policy'
    kind: 'bundle'
    bundle: string
    permissions: string[]
    permsHash: string
  }
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status })
}

function expectSigned(request: Request, method: string, path: string): void {
  const authorization = request.headers.get('authorization')
  expect(authorization?.startsWith('Bearer ')).toBe(true)
  if (!authorization) throw new Error('request had no Authorization header')
  const token = JSON.parse(authorization.slice('Bearer '.length))
  expect(token.pubkey).toBe(adminPubkey)
  const message = buildAuthMessage(token.pubkey, token.timestamp, method, path, token.nonce)
  expect(ed25519.verify(hexToBytes(token.token), message, hexToBytes(adminPubkey))).toBe(true)
}

async function runWarmUp(baseURL: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = { ...process.env }
  delete env.DEV_RESET_SECRET
  delete env.E2E_TEST_SECRET
  delete env.TEST_RESET_SECRET
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'warm-up-backend.ts'), baseURL], {
    cwd: join(import.meta.dir, '../..'),
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

describe('warm-up-backend', () => {
  test('initializes the founder and creates a member-owned hub through the signed API', async () => {
    const calls: RecordedCall[] = []
    const identityLinks: SigchainLinkRecord[] = []
    let createdHub: CreatedHubBody | undefined
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        const method = request.method
        const path = url.pathname
        expectSigned(request, method, path)
        const body: unknown = method === 'POST' ? await request.json() : undefined
        calls.push({ method, path, body })

        if (method === 'GET' && path === '/api/hubs/founding') return json({ bundles: founderBundles })
        if (path === `/api/users/${adminPubkey}/sigchain`) {
          if (method === 'GET') return json({ links: identityLinks })
          if (method === 'POST') {
            const link = body as SigchainLinkRecord
            identityLinks.push(link)
            return json(link, 201)
          }
        }
        if (method === 'POST' && path === '/api/puk/envelopes') return json({ ok: true }, 201)
        if (method === 'POST' && path === '/api/hubs') {
          createdHub = body as CreatedHubBody
          return json({ hub: { id: createdHub.id, name: createdHub.name } }, 201)
        }
        if (method === 'POST' && path === `/api/hubs/${createdHub?.id}/chain`) {
          const { link } = body as { link: HubChainLink }
          return json({ head: { seq: link.seq, hash: link.entryHash } }, 201)
        }
        if (method === 'GET' && path === `/api/hubs/${createdHub?.id}/users/${adminPubkey}`) {
          const genesis = createdHub?.genesis.body as GenesisBody
          const founder = genesis.members.find(member => member.user === adminPubkey)
          return founder
            ? json({ pubkey: adminPubkey, name: 'Test admin', roles: founder.bundles })
            : json({ error: 'not a member' }, 404)
        }
        return json({ error: `${method} ${path} is not available` }, 404)
      },
    })

    try {
      const result = await runWarmUp(`http://127.0.0.1:${server.port}`)
      expect(result.stderr).toBe('')
      expect(result.code).toBe(0)
      expect(result.stdout).toMatch(/warm-up hub .+ created in/)

      const hub = createdHub
      if (!hub) throw new Error('the warm-up did not create a hub')
      expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
        'GET /api/hubs/founding',
        `GET /api/users/${adminPubkey}/sigchain`,
        `POST /api/users/${adminPubkey}/sigchain`,
        'POST /api/puk/envelopes',
        `POST /api/users/${adminPubkey}/sigchain`,
        'POST /api/hubs',
        `POST /api/hubs/${hub.id}/chain`,
        `POST /api/hubs/${hub.id}/chain`,
      ])
      expect(identityLinks.map(link => link.linkType)).toEqual(['genesis', 'puk_epoch'])
      expect(hub.name).toBe('native-backend-warmup')
      expect(hub.genesis.signerUserHead).toEqual({
        seq: identityLinks[1].seqNo,
        hash: identityLinks[1].hash,
      })
      const genesisBody = hub.genesis.body as GenesisBody
      expect(genesisBody.members).toEqual([{
        user: adminPubkey,
        bundles: ['role-hub-admin', 'role-volunteer'],
      }])

      const policies = calls.filter(call => call.path.endsWith('/chain')).map(call => (call.body as { link: BundlePolicyLink }).link)
      expect(policies.map(link => ({ ...link.body, permsHash: undefined }))).toEqual([
        {
          type: 'policy',
          kind: 'bundle',
          bundle: 'role-hub-admin',
          permissions: ['hub:manage'],
          permsHash: undefined,
        },
        {
          type: 'policy',
          kind: 'bundle',
          bundle: 'role-volunteer',
          permissions: ['calls:answer'],
          permsHash: undefined,
        },
      ])
      expect(policies[0].body.permsHash).toMatch(/^[0-9a-f]{64}$/)
      expect(policies[1].body.permsHash).toMatch(/^[0-9a-f]{64}$/)
      expect(policies.map(link => link.seq)).toEqual([2, 3])
      expect(policies[0].prevHash).toBe(hub.genesis.entryHash)
      expect(policies[1].prevHash).toBe(policies[0].entryHash)

      const memberPath = `/api/hubs/${hub.id}/users/${adminPubkey}`
      const member = await fetch(`http://127.0.0.1:${server.port}${memberPath}`, {
        headers: authHeaders(ADMIN_SEED, 'GET', memberPath),
      })
      expect(member.status).toBe(200)
      expect(await member.json()).toEqual({
        pubkey: adminPubkey,
        name: 'Test admin',
        roles: ['role-hub-admin', 'role-volunteer'],
      })
    } finally {
      server.stop(true)
    }
  }, 30_000)

  test('fails loudly when the backend is unreachable', async () => {
    const closed = Bun.serve({ port: 0, fetch: () => new Response() })
    const baseURL = `http://127.0.0.1:${closed.port}`
    closed.stop(true)

    const result = await runWarmUp(baseURL)
    expect(result.code).not.toBe(0)
    expect(`${result.stdout}\n${result.stderr}`).toContain('[warm-up-backend]')
  }, 30_000)
})

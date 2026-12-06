/**
 * The sip-bridge and signal-notifier images must drop root (#2152).
 *
 * Both oven/bun bases default to uid 0, and these two sidecars hold the most
 * sensitive credentials in the stack (ARI_PASSWORD / BRIDGE_SECRET and the
 * recording fetch path; NOTIFIER_API_KEY, the at-rest key and DATABASE_URL).
 * `docker_userns_remap` is off by default, so container uid 0 is host uid 0 for
 * any escape. Both bases ship an unprivileged `bun` user; the final stage of
 * each Dockerfile must end up running as it.
 *
 * Reads the Dockerfile text rather than building the image: the property is a
 * directive that is either in the final stage's inheritance chain or is not.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const REPO = path.resolve(__dirname, '../../..')

interface Stage {
  name: string | null
  from: string
  lines: string[]
}

/** Split a Dockerfile into stages, dropping comments and blank lines. */
function parseStages(text: string): Stage[] {
  const stages: Stage[] = []
  let current: Stage | null = null
  // Join backslash continuations so a multi-line RUN is one instruction.
  const joined = text.replace(/\\\r?\n/g, ' ')
  for (const raw of joined.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const from = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line)
    if (from) {
      current = { name: from[2] ?? null, from: from[1], lines: [] }
      stages.push(current)
    } else if (current) {
      current.lines.push(line)
    }
  }
  return stages
}

/**
 * The USER in effect at the end of the final stage: the last USER directive in
 * the final stage, else the one inherited from the stage it is built FROM
 * (resolved through `${TARGETARCH}`-style references by testing every
 * candidate stage the reference could expand to).
 */
function effectiveUsers(stages: Stage[], stage: Stage): Array<string | null> {
  const own = [...stage.lines].reverse().find((l) => /^USER\s/i.test(l))
  if (own) return [own.replace(/^USER\s+/i, '').trim()]
  const parents = stages.filter((s) => {
    if (!s.name) return false
    if (stage.from === s.name) return true
    // `FROM runtime-${TARGETARCH}` — match every stage sharing the prefix.
    const prefix = stage.from.split('$')[0]
    return stage.from.includes('$') && prefix !== '' && s.name.startsWith(prefix)
  })
  if (parents.length === 0) return [null] // external image: its own default (root)
  return parents.flatMap((p) => effectiveUsers(stages, p))
}

describe.each([['sip-bridge/Dockerfile'], ['signal-notifier/Dockerfile']])('%s', (file) => {
  const stages = parseStages(readFileSync(path.join(REPO, file), 'utf8'))
  const final = stages[stages.length - 1]

  it('runs its final stage as the unprivileged bun user', () => {
    const users = effectiveUsers(stages, final)
    expect(users.length).toBeGreaterThan(0)
    for (const u of users) expect(u).toBe('bun')
  })

  it('switches user after dependencies are installed and files copied', () => {
    // Installing as root and then dropping is the intended order; a USER before
    // `bun install` would make node_modules unwritable.
    const chain = stages.filter((s) => s.name?.startsWith('runtime'))
    const base = chain.find((s) => s.name === 'runtime-base')
    expect(base).toBeDefined()
    const idx = base!.lines.findIndex((l) => /^USER\s+bun$/i.test(l))
    expect(idx).toBeGreaterThan(-1)
    const lastRoot = Math.max(
      ...base!.lines.map((l, i) => (/^(RUN|COPY|ADD)\s/i.test(l) ? i : -1)),
    )
    expect(idx).toBeGreaterThan(lastRoot)
  })
})

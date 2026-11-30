import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { GRANT_EXCLUDED_PATHS } from '../../orchestrator/src/config.js'
import { checkScopeRouting } from '../../orchestrator/src/scope.js'

/**
 * #3214 — `_worker-rules.md` is folded into every worker prompt, and its
 * write-gate section told every worker that `fleet/verify` refuses two lists
 * and that "everything else is writable". The gate refuses a third:
 * `GRANT_EXCLUDED_PATHS`, the supply chain (`checkScopeRouting`'s
 * `supplyChain`), which no grant clears. #3133 was refused on
 * `.github/workflows/ci.yml` and the cause went unread for hours; it then had
 * to discover `deploy/` empirically, and became a stacked PR.
 *
 * The section now lists the supply-chain entries verbatim. A list copied into
 * prose drifts silently — that is how the class went missing — so this pins
 * the copy to the constant in both directions: an entry added to the config
 * and not to the fragment fails, and so does one the fragment names that the
 * config no longer has.
 */

const RULES_PATH = '.claude/agents/fragments/_worker-rules.md'
const PATHS_MARKER = '  - Paths: '

function readRules(): string {
  return readFileSync(join(process.cwd(), RULES_PATH), 'utf8')
}

/** The `## The write gate` section, up to the next `## ` heading. */
function writeGateSection(rules: string): string {
  const start = rules.indexOf('## The write gate')
  if (start < 0) return ''
  const rest = rules.slice(start)
  const end = rest.indexOf('\n## ', 3)
  return end > 0 ? rest.slice(0, end) : rest
}

/**
 * The backticked entries of the supply-chain list: the `  - Paths: ` line and
 * its 4-space continuation lines. `undefined` when the list is absent, so a
 * deleted list can never read as an empty one that happens to match.
 */
function supplyChainListIn(section: string): string[] | undefined {
  const lines = section.split('\n')
  const at = lines.findIndex((l) => l.startsWith(PATHS_MARKER))
  if (at < 0) return undefined
  const block = [lines[at]]
  for (const l of lines.slice(at + 1)) {
    if (!l.startsWith('    ')) break
    block.push(l)
  }
  return [...block.join('\n').matchAll(/`([^`]+)`/g)].map((m) => m[1])
}

const sorted = (xs: readonly string[]): string[] => [...xs].sort()

describe('#3214 — the worker rules name every class the write gate refuses', () => {
  const section = writeGateSection(readRules())

  it('the write-gate section exists', () => {
    expect(section.length, `${RULES_PATH} has no "## The write gate" section`).toBeGreaterThan(20)
  })

  it('names all three enforced lists, including the supply chain', () => {
    for (const name of ['SECRET_PATH_PATTERNS', 'TRUST_ANCHOR_FILES', 'GRANT_EXCLUDED_PATHS']) {
      expect(section, `the write-gate section does not name \`${name}\``).toContain(`\`${name}\``)
    }
  })

  it('lists exactly the GRANT_EXCLUDED_PATHS entries — no more, no fewer', () => {
    const listed = supplyChainListIn(section)
    expect(listed, `no "${PATHS_MARKER.trim()}" list in the write-gate section of ${RULES_PATH}`).toBeDefined()
    expect(sorted(listed ?? [])).toEqual(sorted(GRANT_EXCLUDED_PATHS))
  })

  it('says a file outside the lane and outside the three classes is routed for review, not refused', () => {
    // What the fragment claims, checked against what the gate does: a file
    // the own lane does not own and that is not supply chain is `outside`
    // (routed to `reviewLanes`) and not `supplyChain` (refused).
    const own = { owned: ['apps/worker/'], notOwned: [] }
    const routed = checkScopeRouting(['apps/android/app/build.gradle.kts'], own, [], GRANT_EXCLUDED_PATHS)
    expect(routed).toEqual({ forbidden: [], supplyChain: [], outside: ['apps/android/app/build.gradle.kts'] })
    const refused = checkScopeRouting(['deploy/ansible/site.yml'], own, [], GRANT_EXCLUDED_PATHS)
    expect(refused.supplyChain).toEqual(['deploy/ansible/site.yml'])

    expect(section).toContain('`reviewLanes`')
    expect(section).toMatch(/Everything else is writable, and it is yours to take/)
    // The point the old line made about test input is kept, not deleted.
    expect(section).toContain('public certificates and\n  annotated chains used as test input')
  })
})

describe('#3214 — the rail itself detects drift (mutation)', () => {
  const section = writeGateSection(readRules())
  const listed = supplyChainListIn(section) ?? []

  it('reads a real list, not a vacuous one', () => {
    expect(listed.length).toBeGreaterThan(20)
    expect(listed).toContain('deploy/')
    expect(listed).toContain('.github/workflows/')
  })

  it('an entry added to the config but not the fragment fails the comparison', () => {
    const grown = [...GRANT_EXCLUDED_PATHS, 'some/new-supply-chain-path/']
    expect(sorted(listed)).not.toEqual(sorted(grown))
  })

  it('an entry dropped from the fragment fails the comparison', () => {
    const dropped = section.replace('`deploy/`, ', '')
    expect(dropped).not.toBe(section)
    expect(sorted(supplyChainListIn(dropped) ?? [])).not.toEqual(sorted(GRANT_EXCLUDED_PATHS))
  })

  it('a deleted list is reported as absent, never as an empty match', () => {
    const gone = section.split('\n').filter((l) => !l.startsWith(PATHS_MARKER) && !l.startsWith('    ')).join('\n')
    expect(supplyChainListIn(gone)).toBeUndefined()
  })
})

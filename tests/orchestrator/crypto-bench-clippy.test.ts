import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { parse as parseToml } from 'smol-toml'
import { parse as parseYaml } from 'yaml'

/**
 * Rail: a Cargo target with `required-features` does not exist unless those features
 * are on, so `cargo clippy --all-targets` silently skips it. The instructions bench
 * (`required-features = ["bench-seams"]`) sat unlinted behind CI's `--features mobile`
 * clippy step until this rail. Every such target must be built by at least one clippy
 * invocation in `.github/workflows/*.yml` that passes `--all-targets` and enables
 * every feature the target requires (a feature counts when enabled directly or
 * through another feature's list in `[features]`).
 */

const ROOT = join(__dirname, '..', '..')
const CRATE = 'packages/crypto'
const CRATE_MANIFEST = `${CRATE}/Cargo.toml`

type Manifest = {
  features?: Record<string, string[]>
  [kind: string]: unknown
}

const manifest = parseToml(readFileSync(join(ROOT, CRATE_MANIFEST), 'utf8')) as Manifest
const featureTable = manifest.features ?? {}

/** `a` -> {a, whatever a lists that is itself a feature}, transitively. `dep:x` and `x/y` entries are not features. */
function expand(enabled: string[]): Set<string> {
  const out = new Set<string>()
  const pending = [...enabled]
  while (pending.length > 0) {
    const f = pending.pop() as string
    if (out.has(f)) continue
    out.add(f)
    for (const implied of featureTable[f] ?? []) if (implied in featureTable) pending.push(implied)
  }
  return out
}

interface Target {
  kind: string
  name: string
  requiredFeatures: string[]
}

const targets: Target[] = ['bin', 'bench', 'test', 'example'].flatMap((kind) =>
  ((manifest[kind] as { name: string; 'required-features'?: string[] }[] | undefined) ?? []).flatMap((t) =>
    t['required-features'] ? [{ kind, name: t.name, requiredFeatures: t['required-features'] }] : [],
  ),
)

interface ClippyRun {
  where: string
  allTargets: boolean
  features: Set<string>
}

/** Every `cargo clippy` over this crate in the workflows' `run:` steps (and `run:` lines inside them). */
function clippyRuns(): ClippyRun[] {
  const runs: ClippyRun[] = []
  const files = ['ci.yml']
  for (const file of files) {
    const wf = parseYaml(readFileSync(join(ROOT, '.github/workflows', file), 'utf8')) as {
      jobs: Record<string, { steps?: { name?: string; run?: string }[] }>
    }
    for (const [jobId, job] of Object.entries(wf.jobs)) {
      for (const step of job.steps ?? []) {
        for (const line of (step.run ?? '').split('\n')) {
          if (!/\bcargo clippy\b/.test(line) || !line.includes(CRATE_MANIFEST)) continue
          const cmd = line.split(' -- ')[0]
          const enabled = [...cmd.matchAll(/--features[ =](\S+)/g)].flatMap((m) => m[1].split(','))
          runs.push({
            where: `${file}:${jobId}:${step.name ?? '(unnamed)'}`,
            allTargets: /--all-targets\b/.test(cmd),
            features: expand(enabled),
          })
        }
      }
    }
  }
  return runs
}

describe(`every ${CRATE} target with required-features is linted by CI`, () => {
  const runs = clippyRuns()

  it('finds the targets and the clippy steps this rail is about', () => {
    expect(targets.map((t) => `${t.kind}:${t.name}`)).toEqual(
      expect.arrayContaining(['bench:instructions', 'bin:uniffi-bindgen']),
    )
    expect(runs.length).toBeGreaterThanOrEqual(2)
  })

  for (const target of targets) {
    it(`${target.kind} ${target.name} (requires ${target.requiredFeatures.join(', ')}) is built by a CI clippy step`, () => {
      const covering = runs.filter(
        (r) => r.allTargets && target.requiredFeatures.every((f) => r.features.has(f)),
      )
      expect(
        covering.map((r) => r.where),
        `no \`cargo clippy ${CRATE_MANIFEST} --all-targets\` step in .github/workflows enables ${target.requiredFeatures.join(', ')}, so clippy never builds ${target.kind} \`${target.name}\``,
      ).not.toHaveLength(0)
    })
  }
})

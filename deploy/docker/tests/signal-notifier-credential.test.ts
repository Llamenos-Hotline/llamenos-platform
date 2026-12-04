/**
 * The Signal notifier's shared credential AND its address each have ONE name end to
 * end (#3340, #3395).
 *
 * It used to have two. The worker read `SIGNAL_NOTIFIER_BEARER_TOKEN` in one route
 * and `NOTIFIER_API_KEY` in another, the compose files forwarded only the second, the
 * Ansible worker template and `.env.example` set only the first, and the sidecar read
 * only the second and exits when it is empty. So on either deploy path one group of
 * Signal calls sent an empty credential and the sidecar refused it: Docker broke
 * recovery-group calls, Ansible broke conversation notifications. It failed closed — no
 * default token was ever used — which is why nothing noticed.
 *
 * What this pins, from the sidecar outward (the sidecar is the authority on the name):
 *   1. no worker module reads the old name — the one place that mentions it is the
 *      server entry point, which only warns that it is no longer read;
 *   2. every compose file that configures the sidecar names the credential the way the
 *      sidecar reads it, and the app side of each compose file does the same;
 *   3. the Ansible worker .env template and both .env.example files set that same name;
 *   4. the address follows the same rule, with ONE mechanism for both names: the retired
 *      `NOTIFIER_URL` is matched by the same RETIRED pattern as the retired
 *      `NOTIFIER_API_KEY`, so each is pinned everywhere the other is. The worker reads
 *      `SIGNAL_NOTIFIER_URL` (the server entry point maps it, the conversation route and
 *      the health probe consume it), and both compose files hand the app that name;
 *   5. neither deploy path gives the credential a default in the base files, and the
 *      sidecar still refuses to start without it. A placeholder would turn "fails
 *      closed" into "every deployment shares one well-known token".
 */
import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'

const ROOT = resolve(__dirname, '../../..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

/** The name the sidecar reads, taken from the sidecar's own source. */
const sidecarSource = read('signal-notifier/src/index.ts')
const CREDENTIAL = /const apiKey = process\.env\.([A-Z_]+) \?\? ''/.exec(sidecarSource)?.[1] ?? ''
const PREVIOUS = /const apiKeyPrevious = process\.env\.([A-Z_]+) \?\? ''/.exec(sidecarSource)?.[1] ?? ''

/**
 * The retired names: the credential (`NOTIFIER_API_KEY`, #3340) and the sidecar address
 * (`NOTIFIER_URL`, #3395). One pattern for both, so a place pinned against one is pinned
 * against the other. The preceded-by check keeps `SIGNAL_NOTIFIER_URL` and the old
 * plans' `SIGNAL_NOTIFIER_API_KEY` from being it.
 */
const DEPRECATED = /(?<![A-Z_])NOTIFIER_(?:API_KEY|URL)(?![A-Z0-9])/

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'generated' || name.startsWith('.')) continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(full)
  }
  return out
}

type ComposeEnv = Record<string, string>
function composeEnv(file: string, service: string): ComposeEnv | undefined {
  const doc = parseYaml(read(file)) as { services?: Record<string, { environment?: string[] | Record<string, unknown> }> }
  const env = doc.services?.[service]?.environment
  if (!env) return undefined
  if (Array.isArray(env)) {
    return Object.fromEntries(env.map((e) => {
      const i = e.indexOf('=')
      return i < 0 ? [e, ''] : [e.slice(0, i), e.slice(i + 1)]
    }))
  }
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, String(v ?? '')]))
}

const COMPOSE_FILES = [
  'deploy/docker/docker-compose.yml',
  'deploy/docker/docker-compose.dev.yml',
  'deploy/docker/docker-compose.ci.yml',
  'deploy/docker/docker-compose.test.yml',
  'deploy/docker/docker-compose.production.yml',
]

describe('Signal notifier credential and address: one name each, end to end (#3340, #3395)', () => {
  it('the sidecar reads the canonical name and the matching _PREVIOUS rotation name', () => {
    expect(CREDENTIAL).toBe('SIGNAL_NOTIFIER_BEARER_TOKEN')
    expect(PREVIOUS).toBe(`${CREDENTIAL}_PREVIOUS`)
  })

  it('the sidecar still refuses to start on an empty credential, and gives it no default', () => {
    expect(sidecarSource).toMatch(new RegExp(`if \\(!apiKey\\) \\{[\\s\\S]*?process\\.exit\\(1\\)`))
    expect(sidecarSource).toMatch(/const apiKey = process\.env\.[A-Z_]+ \?\? ''/)
  })

  describe('no worker module reads a deprecated name', () => {
    // Test code is scanned too: a retired name reintroduced in a fixture or a test helper
    // is exactly how it comes back, so `__tests__` is NOT excluded. The one legitimate
    // occurrence is a test asserting the old name is no longer honoured, and it is named
    // here by path and by the shape of the lines allowed to carry the name — a mention
    // anywhere else in that file, or in any other file, still fails.
    const NEGATIVE_ASSERTION_FILE = 'apps/worker/__tests__/unit/routes/health.test.ts'
    const NEGATIVE_ASSERTION_LINES = [
      /^\s*it\('does not treat the retired NOTIFIER_API_KEY as a credential \(#3340\)'/,
      /^\s*env: \{ SIGNAL_NOTIFIER_BEARER_TOKEN: undefined, NOTIFIER_API_KEY: 'legacy-token' \},$/,
      /^\s*it\('does not read the retired NOTIFIER_URL as the sidecar address \(#3395\)'/,
      /^\s*env: \{ SIGNAL_NOTIFIER_URL: undefined, NOTIFIER_URL: 'http:\/\/legacy-notifier:3100' \},$/,
    ]

    const files = walk(join(ROOT, 'apps/worker'))

    /** Lines mentioning the retired name that nothing above permits, as `path:line`. */
    function unpermittedMentions(rel: string, text: string): string[] {
      return text.split('\n').flatMap((line, i) => {
        if (!DEPRECATED.test(line)) return []
        const permitted = rel === NEGATIVE_ASSERTION_FILE && NEGATIVE_ASSERTION_LINES.some((re) => re.test(line))
        return permitted ? [] : [`${rel}:${i + 1}`]
      })
    }

    it('scans a real tree, test code included (a walk that found nothing would pass vacuously)', () => {
      expect(files.length).toBeGreaterThan(100)
      expect(files.some((f) => relative(ROOT, f).includes('/__tests__/'))).toBe(true)
    })

    it('apps/worker mentions a retired name nowhere but the tests that assert it is not honoured', () => {
      const offenders = files.flatMap((f) => unpermittedMentions(relative(ROOT, f), readFileSync(f, 'utf8')))
      expect(offenders).toEqual([])
    })

    it('the permitted negative assertion exists, so the allowance cannot outlive the test it is for', () => {
      const lines = read(NEGATIVE_ASSERTION_FILE).split('\n').filter((l) => DEPRECATED.test(l))
      expect(lines.length).toBe(NEGATIVE_ASSERTION_LINES.length)
      for (const re of NEGATIVE_ASSERTION_LINES) expect(lines.some((l) => re.test(l))).toBe(true)
    })

    it('the matcher is not blind: the same name in any other line or file is reported', () => {
      expect(unpermittedMentions(NEGATIVE_ASSERTION_FILE, `  env: { NOTIFIER_API_KEY: 'x' },`)).toEqual([`${NEGATIVE_ASSERTION_FILE}:1`])
      expect(unpermittedMentions('apps/worker/routes/other.ts', `c.env.NOTIFIER_API_KEY`)).toEqual(['apps/worker/routes/other.ts:1'])
      expect(unpermittedMentions('apps/worker/routes/conversations.ts', `notifierUrl: c.env.NOTIFIER_URL,`)).toEqual(['apps/worker/routes/conversations.ts:1'])
      expect(unpermittedMentions(NEGATIVE_ASSERTION_FILE, `  env: { NOTIFIER_URL: 'x' },`)).toEqual([`${NEGATIVE_ASSERTION_FILE}:1`])
      expect(unpermittedMentions('apps/worker/types/infra.ts', `  NOTIFIER_URL?: string`)).toEqual(['apps/worker/types/infra.ts:1'])
      // The canonical names are not mistaken for the retired ones.
      expect(unpermittedMentions('apps/worker/routes/x.ts', `c.env.SIGNAL_NOTIFIER_URL; SIGNAL_NOTIFIER_API_KEY`)).toEqual([])
      expect(unpermittedMentions('apps/worker/__tests__/helpers/env.ts', `NOTIFIER_API_KEY: 'k'`)).toEqual(['apps/worker/__tests__/helpers/env.ts:1'])
    })

    it('src/client mentions neither retired name', () => {
      const offenders = walk(join(ROOT, 'src/client')).filter((f) => DEPRECATED.test(readFileSync(f, 'utf8'))).map((f) => relative(ROOT, f))
      expect(offenders).toEqual([])
    })

    it('src/server reads them nowhere but the two warnings in index.ts, which never use the value', () => {
      const server = walk(join(ROOT, 'src/server'))
      const offenders = server.filter((f) => DEPRECATED.test(readFileSync(f, 'utf8'))).map((f) => relative(ROOT, f))
      expect(offenders).toEqual(['src/server/index.ts'])
      const lines = read('src/server/index.ts').split('\n').filter((l) => DEPRECATED.test(l))
      expect(lines.length).toBeGreaterThan(0)
      for (const line of lines) {
        // A comment, a warning's message, or the warning's condition: a truthiness test
        // inside an `if (...)`, never an assignment and never an argument.
        expect(line).toMatch(/^\s*\/\/|^\s*console\.warn\(|^\s*if \(.*process\.env\.NOTIFIER_(API_KEY|URL)\) \{$/)
        expect(line).not.toMatch(/=\s*(readSecret|process\.env)/)
      }
    })

    it('the sidecar address is read under its canonical name only', () => {
      expect(read('src/server/index.ts')).toMatch(/const notifierUrl = process\.env\.SIGNAL_NOTIFIER_URL \|\| ''/)
      expect(read('apps/worker/routes/conversations.ts')).toMatch(/notifierUrl: c\.env\.SIGNAL_NOTIFIER_URL,/)
      expect(read('apps/worker/routes/health.ts')).toMatch(/env\.SIGNAL_NOTIFIER_URL as string \| undefined/)
    })
  })

  describe('compose', () => {
    for (const file of COMPOSE_FILES) {
      const sidecar = composeEnv(file, 'signal-notifier')
      const app = composeEnv(file, 'app')

      if (sidecar) {
        it(`${file}: the sidecar is given ${CREDENTIAL}, not a retired name`, () => {
          expect(Object.keys(sidecar)).toContain(CREDENTIAL)
          expect(Object.keys(sidecar).filter((k) => DEPRECATED.test(k))).toEqual([])
          if (sidecar[`${PREVIOUS}`] !== undefined) expect(Object.keys(sidecar)).toContain(PREVIOUS)
        })
      }

      if (app && Object.keys(app).some((k) => /NOTIFIER_(API_KEY|BEARER_TOKEN)/.test(k))) {
        it(`${file}: the app forwards ${CREDENTIAL}, not a retired name`, () => {
          expect(Object.keys(app)).toContain(CREDENTIAL)
          expect(Object.keys(app).filter((k) => DEPRECATED.test(k))).toEqual([])
        })
      }
    }

    // The keys-only checks above cannot see `SIGNAL_NOTIFIER_BEARER_TOKEN=${NOTIFIER_API_KEY:-…}`:
    // the canonical key is present, but its VALUE is read from the retired name, which keeps the
    // retired variable load-bearing. So the whole file text is checked, comments aside.
    for (const file of COMPOSE_FILES) {
      it(`${file}: the retired name appears nowhere, not even as the source of a value`, () => {
        const live = read(file).split('\n').filter((l) => !/^\s*#/.test(l))
        expect(live.filter((l) => DEPRECATED.test(l))).toEqual([])
      })
    }

    for (const file of ['deploy/docker/docker-compose.yml', 'deploy/docker/docker-compose.test.yml']) {
      it(`${file}: the app is told the sidecar's address as SIGNAL_NOTIFIER_URL`, () => {
        const app = composeEnv(file, 'app')
        expect(Object.keys(app ?? {})).toContain('SIGNAL_NOTIFIER_URL')
        expect(app?.SIGNAL_NOTIFIER_URL).toMatch(/http:\/\/signal-notifier:3100\}?$/)
      })
    }

    it('the base compose file passes the credential to BOTH sides, with no default', () => {
      const app = composeEnv('deploy/docker/docker-compose.yml', 'app')
      const sidecar = composeEnv('deploy/docker/docker-compose.yml', 'signal-notifier')
      // `${NAME:-}` — an unset credential reaches the container EMPTY, so the sidecar
      // refuses to start and the app reports no Signal; never a shared placeholder.
      expect(app?.[CREDENTIAL]).toBe(`\${${CREDENTIAL}:-}`)
      expect(sidecar?.[CREDENTIAL]).toBe(`\${${CREDENTIAL}:-}`)
      expect(sidecar?.[PREVIOUS]).toBe(`\${${PREVIOUS}:-}`)
    })
  })

  describe('operator-facing config sets the same name', () => {
    it('the Ansible worker .env template renders it', () => {
      const tpl = read('deploy/ansible/templates/env/_worker-required-env.j2')
      expect(tpl).toMatch(new RegExp(`^${CREDENTIAL}=\\{\\{ signal_notifier_bearer_token \\}\\}$`, 'm'))
      expect(tpl).not.toMatch(DEPRECATED)
    })

    for (const file of ['.env.example', 'deploy/docker/.env.example']) {
      it(`${file} sets ${CREDENTIAL} and not a retired name`, () => {
        const text = read(file)
        expect(text).toMatch(new RegExp(`^${CREDENTIAL}=`, 'm'))
        expect(text).not.toMatch(DEPRECATED)
      })
    }

    it('the rotation variable, where documented, follows the rename', () => {
      expect(read('.env.example')).toMatch(new RegExp(`^${PREVIOUS}=`, 'm'))
    })

    it('no workflow or CI action sets the retired name', () => {
      const offenders = ['.github/workflows/ci.yml', '.github/workflows/main-canary.yml', '.github/actions/bootstrap-backend/action.yml']
        .filter((f) => DEPRECATED.test(read(f)))
      expect(offenders).toEqual([])
    })
  })
})

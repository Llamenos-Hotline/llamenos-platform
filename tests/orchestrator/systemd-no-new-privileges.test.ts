import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Every fleet service unit starts agents or runs repository code (the
 * `llamenos-fleet` / watchdog wrappers are symlinks into the checkout and
 * execute it with bun), so each one must carry `NoNewPrivileges=yes`: a setuid
 * binary or sudo reached from untrusted agent output or repository code must not
 * be able to gain privileges. A new unit is covered the moment it lands in
 * orchestrator/systemd/; leaving one out needs an entry in EXEMPT with a reason.
 */
const SYSTEMD_DIR = join(import.meta.dirname, '..', '..', 'orchestrator', 'systemd')

/**
 * Units deliberately left out, unit name -> why it never runs agents or
 * repository code. Empty today: all six services execute the checkout.
 */
const EXEMPT: Readonly<Record<string, string>> = {}

/** The effective value of `key` in the [Service] section: the last assignment wins, as in systemd. */
function serviceDirective(unitText: string, key: string): string | undefined {
  let section = ''
  let value: string | undefined
  for (const raw of unitText.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    const header = /^\[(.+)\]$/.exec(line)
    if (header !== null) { section = header[1] ?? ''; continue }
    if (section !== 'Service') continue
    const eq = line.indexOf('=')
    if (eq > 0 && line.slice(0, eq).trim() === key) value = line.slice(eq + 1).trim()
  }
  return value
}

const serviceFiles = readdirSync(SYSTEMD_DIR).filter((f) => f.endsWith('.service'))

describe('orchestrator systemd units: NoNewPrivileges', () => {
  it('found the service units to check', () => {
    // MUTATION GUARD: a glob that matched nothing would make the it.each below vacuous.
    expect(serviceFiles.length).toBeGreaterThan(0)
  })

  it('every exemption names a real unit and gives a reason', () => {
    for (const [unit, reason] of Object.entries(EXEMPT)) {
      expect(serviceFiles, `EXEMPT names ${unit}, which is not in orchestrator/systemd`).toContain(unit)
      expect(reason.trim().length, `${unit} is exempt without a reason`).toBeGreaterThan(0)
    }
  })

  it.each(serviceFiles.filter((f) => !(f in EXEMPT)))('%s sets NoNewPrivileges=yes', (file) => {
    const text = readFileSync(join(SYSTEMD_DIR, file), 'utf8')
    expect(serviceDirective(text, 'NoNewPrivileges'), `${file} must set NoNewPrivileges=yes in [Service]`).toBe('yes')
  })

  describe('the directive reader', () => {
    it('ignores comments, other sections and an earlier value overridden later', () => {
      expect(serviceDirective('[Service]\n# NoNewPrivileges=yes\nType=oneshot\n', 'NoNewPrivileges')).toBeUndefined()
      expect(serviceDirective('[Unit]\nNoNewPrivileges=yes\n[Service]\nType=oneshot\n', 'NoNewPrivileges')).toBeUndefined()
      expect(serviceDirective('[Service]\nNoNewPrivileges=yes\nNoNewPrivileges=no\n', 'NoNewPrivileges')).toBe('no')
      expect(serviceDirective('[Service]\nNoNewPrivileges = yes\n', 'NoNewPrivileges')).toBe('yes')
    })
  })
})

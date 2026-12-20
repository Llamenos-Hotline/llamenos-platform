import { describe, expect, test } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseFleetApproveArgs } from '../../orchestrator/src/fleet-approve-args.js'

const HEAD = 'a'.repeat(40)

/** Every `bun run scripts/fleet-approve.ts …` form the script's own header documents. */
function documentedForms(): string[][] {
  const src = readFileSync(join(import.meta.dirname, '..', '..', 'scripts', 'fleet-approve.ts'), 'utf8')
  const header = src.slice(0, src.indexOf('*/'))
  return [...header.matchAll(/bun run scripts\/fleet-approve\.ts([^#\n]*)/g)].map((m) =>
    (m[1] ?? '').trim().split(/\s+/).filter((t) => t.length > 0).map((t) => (t === '<pr>' ? '42' : t === '<sha>' ? HEAD : t)),
  )
}

describe('fleet-approve argument parsing (#3868 F1)', () => {
  test('the plain documented `<pr>` invocation parses — the PR number at index 0', () => {
    expect(parseFleetApproveArgs(['42'])).toEqual({ pr: 42, check: false, expectedHead: undefined })
  })

  test('--check <pr>', () => {
    expect(parseFleetApproveArgs(['--check', '42'])).toEqual({ pr: 42, check: true, expectedHead: undefined })
  })

  test('--check --head <sha> <pr>', () => {
    expect(parseFleetApproveArgs(['--check', '--head', HEAD, '42'])).toEqual({ pr: 42, check: true, expectedHead: HEAD })
  })

  test('--head <sha> <pr> binds the writing mode too', () => {
    expect(parseFleetApproveArgs(['--head', HEAD, '42'])).toEqual({ pr: 42, check: false, expectedHead: HEAD })
  })

  test('flags and the PR number may come in any order', () => {
    const want = { pr: 42, check: true, expectedHead: HEAD }
    expect(parseFleetApproveArgs(['42', '--check', '--head', HEAD])).toEqual(want)
    expect(parseFleetApproveArgs(['--head', HEAD, '--check', '42'])).toEqual(want)
    expect(parseFleetApproveArgs(['--head', HEAD, '42', '--check'])).toEqual(want)
    expect(parseFleetApproveArgs(['42', '--head', HEAD])).toEqual({ pr: 42, check: false, expectedHead: HEAD })
  })

  test('a numeric --head value is the head, never the PR number', () => {
    expect(parseFleetApproveArgs(['--head', '1234567', '42'])).toEqual({ pr: 42, check: false, expectedHead: '1234567' })
    expect(parseFleetApproveArgs(['--head', '1234567'])).toBeUndefined()
  })

  test.each([
    [[]],
    [['--check']],
    [['0']],
    [['-1']],
    [['4x']],
    [['42', '43']],
    [['--head']],
    [['--head', '--check', '42']],
    [['--head', HEAD, '--head', HEAD, '42']],
    [['--bogus', '42']],
    [['--', '42']],
  ])('%j is a usage error', (argv) => {
    expect(parseFleetApproveArgs(argv)).toBeUndefined()
  })

  test('every invocation form the script documents parses', () => {
    const forms = documentedForms()
    expect(forms.length).toBeGreaterThanOrEqual(4) // an empty scan would pass vacuously
    for (const argv of forms) expect(parseFleetApproveArgs(argv), argv.join(' ')).toBeDefined()
  })

  test('the script parses through this module, not its own copy', () => {
    const src = readFileSync(join(import.meta.dirname, '..', '..', 'scripts', 'fleet-approve.ts'), 'utf8')
    expect(src).toContain('parseFleetApproveArgs(process.argv.slice(2))')
  })
})

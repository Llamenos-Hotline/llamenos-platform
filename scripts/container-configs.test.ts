// @suite: repo
/**
 * Rails for scripts/ci/check-container-configs.ts (#3920): a scanner that skips a
 * file and exits 0 must fail here, and every tracked Dockerfile and compose file
 * must be one the scan lists.
 *
 * Report fixtures are cut down from real reports: Trivy 0.69.3 `config --format
 * json` and KICS 2.2.3 `--report-formats json`. Nothing here runs a scanner:
 * the exit-code tests put stand-ins for `trivy` and `docker` on PATH.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnGit } from './lib/git-ancestry'
import {
  CannotScan,
  discover,
  EXCLUSIONS,
  inlineMutes,
  judge,
  readKicsReport,
  readTrivyReport,
  withDetectionMarker,
  type Finding,
  type TrivyReport,
} from './ci/check-container-configs'
import { tmpDir, cleanupTmpDirs } from '../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const REPO = join(import.meta.dir, '..')

function repo(files: Record<string, string>): string {
  const root = tmpDir('container-configs-')
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  for (const args of [['init', '-q'], ['add', '-A']]) {
    const res = spawnGit(root)(args)
    if (res.exitCode !== 0) throw new Error(res.stderr)
  }
  return root
}

describe('discovery on the real tree', () => {
  const found = discover(REPO)

  test('lists the Dockerfiles outside deploy/docker', () => {
    expect(found.dockerfiles).toEqual(
      expect.arrayContaining([
        'Dockerfile.build',
        'apps/desktop/linphone-sdk-linux-x86_64.Dockerfile',
        'deploy/docker/Dockerfile',
        'deploy/docker/Dockerfile.asterisk',
        'deploy/docker/Dockerfile.ci-base',
        'scripts/iso-builder/Dockerfile',
        'signal-notifier/Dockerfile',
        'sip-bridge/Dockerfile',
      ]),
    )
  })

  test('lists every compose file under deploy/docker, overlays included', () => {
    const tracked = spawnGit(REPO)(['ls-files', '-z', '--', 'deploy/docker/**/docker-compose*.yml', 'deploy/docker/docker-compose*.yml'])
      .stdout.split('\0')
      .filter(Boolean)
    expect(tracked.length).toBeGreaterThanOrEqual(12)
    expect(found.composeFiles).toEqual(expect.arrayContaining(tracked))
  })

  test('does not take an Ansible vars file named compose.yml for a compose file', () => {
    expect(found.composeFiles).not.toContain('deploy/ansible/playbooks/group_vars/all/compose.yml')
  })

  test('the workflow path filter starts the scan for every file it lists', () => {
    const workflow = Bun.YAML.parse(readFileSync(join(REPO, '.github/workflows/security-audit.yml'), 'utf8')) as {
      on: Record<'push' | 'pull_request', { paths: string[] }>
    }
    for (const event of ['push', 'pull_request'] as const) {
      const globs = workflow.on[event].paths.map((p) => new Bun.Glob(p))
      const unmatched = [...found.dockerfiles, ...found.composeFiles].filter((file) => !globs.some((g) => g.match(file)))
      expect(unmatched).toEqual([])
    }
  })
})

describe('discovery rules', () => {
  test('takes a compose file by its content, whatever it is called', () => {
    const root = repo({
      'infra/stack.yaml': 'services:\n  a:\n    privileged: true\n',
      'x/docker-compose.networks.yml': 'networks:\n  n: {}\n',
      '.github/workflows/ci.yml': 'jobs:\n  a:\n    services:\n      db: {}\n',
      'Containerfile': 'FROM scratch\n',
      'a/b.dockerfile': 'FROM scratch\n',
      'a/.dockerignore': 'x\n',
    })
    expect(discover(root)).toEqual({
      composeFiles: ['infra/stack.yaml', 'x/docker-compose.networks.yml'],
      dockerfiles: ['Containerfile', 'a/b.dockerfile'],
    })
  })

  test('a YAML file that does not parse stops the scan instead of dropping out of it', () => {
    const root = repo({ 'stack.yml': 'services:\n  a: [\n', 'Dockerfile': 'FROM scratch\n' })
    expect(() => discover(root)).toThrow(CannotScan)
  })

  test('finding nothing to scan is an error', () => {
    expect(() => discover(repo({ 'README.md': 'x\n' }))).toThrow(CannotScan)
    expect(() => discover(tmpDir('container-configs-nogit-'))).toThrow(CannotScan)
  })
})

const kicsReport = (over: Record<string, unknown> = {}) => ({
  files_scanned: 1,
  files_parsed: 1,
  files_failed_to_scan: 0,
  queries_total: 21,
  queries_failed_to_execute: 0,
  queries: [],
  ...over,
})

const stub = (body: string): string => `#!${process.execPath}
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
const after = (flag) => args[args.indexOf(flag) + 1]
${body}`

const STUB_TRIVY = stub(`
const cacheDir = after('--cache-dir')
writeFileSync(process.env.TRIVY_CALL, JSON.stringify({ args, cacheDir, cacheExisted: existsSync(cacheDir) }))
const report = { Results: [{ Target: 'Dockerfile', Class: 'config', Type: 'dockerfile' }] }
if (process.env.TRIVY_WRITES !== 'nothing') {
  writeFileSync(after('--output'), process.env.TRIVY_WRITES === 'garbage' ? 'not json' : JSON.stringify(report))
}
`)

const STUB_DOCKER = stub(`
const out = args.find((a) => a.endsWith(':/out')).slice(0, -':/out'.length)
const report = ${JSON.stringify(kicsReport())}
if (process.env.DOCKER_WRITES !== 'nothing') {
  writeFileSync(join(out, after('--output-name') + '.json'), process.env.DOCKER_WRITES === 'garbage' ? 'not json' : JSON.stringify(report))
}
`)

/** Run the whole scan over a two-file tree, with only git and the given stubs on PATH. */
function runScan({ without, ...env }: { without?: 'trivy' | 'docker'; TRIVY_WRITES?: string; DOCKER_WRITES?: string }) {
  const root = repo({ Dockerfile: 'FROM scratch\n', 'docker-compose.yml': 'services:\n  a:\n    image: x\n' })
  const bin = tmpDir('container-configs-bin-')
  symlinkSync(Bun.which('git')!, join(bin, 'git'))
  if (without !== 'trivy') writeFileSync(join(bin, 'trivy'), STUB_TRIVY, { mode: 0o755 })
  if (without !== 'docker') writeFileSync(join(bin, 'docker'), STUB_DOCKER, { mode: 0o755 })
  const call = join(bin, 'trivy-call.json')
  const script = JSON.stringify(join(REPO, 'scripts/ci/check-container-configs.ts'))
  const res = Bun.spawnSync(
    [process.execPath, '-e', `const { run } = await import(${script}); process.exit(run(${JSON.stringify(root)}, undefined))`],
    { env: { PATH: bin, TRIVY_CALL: call, ...env }, stdout: 'pipe', stderr: 'pipe' },
  )
  return {
    exit: res.exitCode,
    output: res.stdout.toString() + res.stderr.toString(),
    trivyCall: () => JSON.parse(readFileSync(call, 'utf8')) as { args: string[]; cacheDir: string; cacheExisted: boolean },
  }
}

describe('a whole run', () => {
  // The control for the cases below: both reports are accepted and a verdict is
  // reached (the real exclusions are stale in a two-file tree).
  test('exits 1 on a finding', () => {
    const { exit, output } = runScan({})
    expect(output).toContain('Stale exclusion')
    expect(output).not.toContain('could not run')
    expect(exit).toBe(1)
  })

  test.each([
    ['trivy is not installed', { without: 'trivy' }],
    ['docker is not installed', { without: 'docker' }],
    ['Trivy writes no report', { TRIVY_WRITES: 'nothing' }],
    ['the Trivy report is not JSON', { TRIVY_WRITES: 'garbage' }],
    ['KICS writes no report', { DOCKER_WRITES: 'nothing' }],
    ['the KICS report is not JSON', { DOCKER_WRITES: 'garbage' }],
  ] as const)('exits 2 when %s', (_name, over) => {
    const { exit, output } = runScan(over)
    expect(output).toContain('Container config scan could not run')
    expect(exit).toBe(2)
  })

  // `--skip-check-update` alone loads whatever bundle an earlier run cached.
  test('Trivy judges with the checks built into its binary: no update, and no cache to load', () => {
    const { trivyCall } = runScan({})
    const { args, cacheDir, cacheExisted } = trivyCall()
    expect(args).toContain('--skip-check-update')
    expect(cacheDir).toContain('container-configs-')
    expect(cacheExisted).toBe(false)
    expect(existsSync(cacheDir)).toBe(false)
  })
})

type Misconfigurations = NonNullable<NonNullable<TrivyReport['Results']>[number]['Misconfigurations']>

const trivyReport = (targets: string[], failures: Misconfigurations = []): TrivyReport => ({
  Results: targets.map((Target) => ({
    Target,
    Class: 'config',
    Type: 'dockerfile',
    Misconfigurations: failures,
  })),
})

describe('Trivy report', () => {
  test('a tracked Dockerfile the report does not list is an error naming it', () => {
    expect(() => readTrivyReport(trivyReport(['Dockerfile']), ['Dockerfile', 'sip-bridge/Dockerfile'])).toThrow(
      'sip-bridge/Dockerfile',
    )
    expect(() => readTrivyReport({}, ['Dockerfile'])).toThrow(CannotScan)
  })

  test('returns failures only, with file, rule and severity', () => {
    const report = trivyReport(
      ['sip-bridge/Dockerfile'],
      [
        { ID: 'DS-0002', Severity: 'HIGH', Title: 'root user', Status: 'FAIL', CauseMetadata: {} },
        { ID: 'DS-0001', Severity: 'MEDIUM', Title: 'latest', Status: 'PASS', CauseMetadata: {} },
      ],
    )
    expect(readTrivyReport(report, ['sip-bridge/Dockerfile'])).toEqual([
      { file: 'sip-bridge/Dockerfile', rule: 'DS-0002', severity: 'HIGH', title: 'root user', line: undefined, at: '' },
    ])
  })
})

describe('KICS report', () => {
  test.each([
    ['the file was skipped', { files_scanned: 0, files_parsed: 0 }],
    ['the file did not parse', { files_parsed: 0 }],
    ['a file failed to scan', { files_failed_to_scan: 1 }],
    ['a query crashed', { queries_failed_to_execute: 1 }],
    ['no query ran', { queries_total: 0 }],
  ])('is an error when %s', (_name, over) => {
    expect(() => readKicsReport(kicsReport(over), 'a/docker-compose.yml')).toThrow('a/docker-compose.yml')
  })

  test('returns one finding per hit, keyed by the service it is in', () => {
    const report = kicsReport({
      queries: [
        {
          query_id: 'ae5b6871',
          query_name: 'Privileged Containers Enabled',
          severity: 'HIGH',
          files: [{ file_name: '../../src/a', line: 265, search_key: 'services.proxy.privileged' }],
        },
      ],
    })
    expect(readKicsReport(report, 'a/docker-compose.yml')).toEqual([
      {
        file: 'a/docker-compose.yml',
        rule: 'ae5b6871',
        severity: 'HIGH',
        title: 'Privileged Containers Enabled',
        line: 265,
        at: 'services.proxy.privileged',
      },
    ])
  })

  test('the detection marker gives an overlay the image line KICS needs, and leaves its services alone', () => {
    const overlay = 'services:\n  app:\n    ports: !reset []\n'
    const marked = withDetectionMarker(overlay)
    expect(marked.startsWith(overlay)).toBe(true)
    // KICS 2.2.3 pkg/analyzer/analyzer.go: dockerComposeServicesRegex.
    const detects = /(^|\n)\s*"?services"?\s*:[\w\W]*\n\s*"?(image|build)"?\s*:/
    expect(detects.test(overlay)).toBe(false)
    expect(detects.test(marked)).toBe(true)
  })
})

describe('inline mute comments', () => {
  // Every spelling the parsers honour: KICS 2.2.3 pkg/model/comment_yaml.go
  // lowercases and accepts `#`, `//`, `;` prefixes; Trivy 0.70.0
  // pkg/iac/ignore/parse.go takes any token starting `trivy:` or `tfsec:`
  // after `#`, `/`, `*`, with `ignore` as any of its sections.
  test.each([
    '# kics-scan ignore',
    '#kics-scan disable=abc',
    '# KICS-Scan ignore-line',
    '#;kics-scan ignore',
    '#//kics-scan ignore',
    '    # trivy:ignore:DS-0002',
    '# tfsec:ignore:x',
    '//trivy:ignore:DS-0002',
    '# trivy:exp:2099-01-01:ignore:DS-0002',
  ])('%s is reported', (comment) => {
    expect(inlineMutes('Dockerfile', `FROM scratch\n${comment}\n`)).toEqual([`Dockerfile:2`])
  })

  test('an image reference that names trivy is not a mute', () => {
    expect(inlineMutes('a.yml', 'image: aquasec/trivy:0.70.0\n# run trivy: nothing is ignored here\n')).toEqual([])
  })

  test('no tracked file carries one', () => {
    const { dockerfiles, composeFiles } = discover(REPO)
    expect([...dockerfiles, ...composeFiles].flatMap((f) => inlineMutes(f, readFileSync(join(REPO, f), 'utf8')))).toEqual([])
  })
})

describe('verdict', () => {
  const finding = (over: Partial<Finding>): Finding => ({
    file: 'sip-bridge/Dockerfile',
    rule: 'DS-0002',
    severity: 'HIGH',
    title: 'root user',
    line: 1,
    at: '',
    ...over,
  })

  test.each(['CRITICAL', 'HIGH'])('%s blocks', (severity) => {
    expect(judge([finding({ severity })], []).blocking).toHaveLength(1)
  })

  test.each(['MEDIUM', 'LOW', 'INFO'])('%s is reported, not blocking', (severity) => {
    const verdict = judge([finding({ severity })], [])
    expect(verdict.blocking).toEqual([])
    expect(verdict.reported).toHaveLength(1)
  })

  test('an exclusion covers only its own file, rule and place', () => {
    const exclusion = { file: 'a.yml', rule: 'r', at: 'services.proxy.', reason: 'why (#1)' }
    const hit = finding({ file: 'a.yml', rule: 'r', at: 'services.proxy.privileged' })
    expect(judge([hit], [exclusion]).excluded).toHaveLength(1)
    for (const other of [{ at: 'services.app.privileged' }, { file: 'b.yml' }, { rule: 's' }]) {
      expect(judge([{ ...hit, ...other }], [exclusion]).blocking).toHaveLength(1)
    }
  })

  test('an exclusion that matches nothing is stale', () => {
    const exclusion = { file: 'a.yml', rule: 'r', reason: 'why (#1)' }
    expect(judge([], [exclusion]).stale).toEqual([exclusion])
  })

  test('every exclusion names a tracked file and gives a reason', () => {
    const { dockerfiles, composeFiles } = discover(REPO)
    for (const exclusion of EXCLUSIONS) {
      expect([...dockerfiles, ...composeFiles]).toContain(exclusion.file)
      expect(exclusion.reason.length).toBeGreaterThan(40)
    }
  })
})

// @suite: repo
/**
 * Rails for scripts/ci/check-container-configs.ts (#3920, #3924): a scanner that
 * skips a file and exits 0 must fail here, and every tracked Dockerfile, compose
 * file and Ansible Compose template must be one the scan lists.
 *
 * Report fixtures are cut down from real reports: Trivy 0.69.3 `config --format
 * json` and KICS 2.2.3 `--report-formats json`. Nothing here runs a scanner or
 * Ansible: the exit-code tests put stand-ins for `trivy`, `docker` and
 * `ansible-playbook` on PATH.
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
  isComposeTemplate,
  judge,
  markLines,
  readKicsReport,
  readMarkers,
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

  test('lists the Compose templates, role copies and partials included, and no other template', () => {
    expect(found.templates).toEqual(
      expect.arrayContaining([
        'deploy/ansible/roles/llamenos-app/templates/compose/app.j2',
        'deploy/ansible/roles/llamenos-ntfy/templates/compose/_ntfy-service.j2',
        'deploy/ansible/roles/llamenos/templates/docker-compose.j2',
        'deploy/ansible/templates/compose/promtail.j2',
      ]),
    )
    expect(found.templates.filter((t) => /\/(env|maintenance)\//.test(t))).toEqual([])
  })

  // The rail for a template the naming and content rules would not recognise.
  test('every template a role task installs as a compose file is listed', () => {
    const tasks = spawnGit(REPO)(['ls-files', '-z', '--', 'deploy/ansible/roles/*/tasks/*.yml']).stdout.split('\0').filter(Boolean)
    const installed = tasks.flatMap((file) => {
      const role = dirname(dirname(file))
      const actions = Bun.YAML.parse(readFileSync(join(REPO, file), 'utf8')) as Record<string, unknown>[] | null
      return (actions ?? []).flatMap((action) => {
        const template = action['ansible.builtin.template'] as { src: string; dest: string } | undefined
        // A relative src is looked up in the role's templates/ directory.
        return template?.dest.endsWith('docker-compose.yml')
          ? [template.src.startsWith('../') ? join(role, 'tasks', template.src) : join(role, 'templates', template.src)]
          : []
      })
    })
    expect(installed.length).toBeGreaterThanOrEqual(19)
    expect(installed.filter((src) => !found.templates.includes(src))).toEqual([])
  })

  test('the workflow path filter starts the scan for every file it lists', () => {
    const workflow = Bun.YAML.parse(readFileSync(join(REPO, '.github/workflows/security-audit.yml'), 'utf8')) as {
      on: Record<'push' | 'pull_request', { paths: string[] }>
    }
    for (const event of ['push', 'pull_request'] as const) {
      const globs = workflow.on[event].paths.map((p) => new Bun.Glob(p))
      const inputs = [...found.dockerfiles, ...found.composeFiles, ...found.templates, 'deploy/ansible/vars.example.yml']
      const unmatched = inputs.filter((file) => !globs.some((g) => g.match(file)))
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
      'deploy/ansible/roles/a/templates/stack.j2': 'services:\n  a: {}\n',
      'deploy/ansible/templates/env/app.j2': 'A={{ a }}\n',
    })
    expect(discover(root)).toEqual({
      composeFiles: ['infra/stack.yaml', 'x/docker-compose.networks.yml'],
      dockerfiles: ['Containerfile', 'a/b.dockerfile'],
      templates: ['deploy/ansible/roles/a/templates/stack.j2'],
    })
  })

  test.each(['roles/a/templates/compose/_body.j2', 'templates/docker-compose.prod.j2', 'templates/x.jinja2'])(
    'takes %s for a compose template',
    (path) => {
      expect(isComposeTemplate(path, path.endsWith('jinja2') ? 'services:\n' : 'image: x\n')).toBe(true)
    },
  )

  test('a compose template the Ansible render cannot reach stops the scan', () => {
    const root = repo({ Dockerfile: 'FROM scratch\n', 'docker-compose.yml': 'services: {}\n', 'other/compose/a.j2': 'services:\n' })
    expect(() => discover(root)).toThrow('other/compose/a.j2')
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

// Stands in for the render: each template comes out as it went in, except that
// lines naming DROP are left out, as an untaken branch would be.
const STUB_ANSIBLE = stub(`
import { readFileSync } from 'node:fs'
const vars = JSON.parse(args[args.length - 1])
for (const { src, dest } of vars.renders) {
  const lines = readFileSync(src, 'utf8').split('\\n').filter((line) => !line.includes('DROP'))
  writeFileSync(join(vars.render_dir, dest), lines.join('\\n'))
}
`)

const STUB_DOCKER = stub(`
const out = args.find((a) => a.endsWith(':/out')).slice(0, -':/out'.length)
const report = ${JSON.stringify(kicsReport())}
if (process.env.DOCKER_WRITES !== 'nothing') {
  writeFileSync(join(out, after('--output-name') + '.json'), process.env.DOCKER_WRITES === 'garbage' ? 'not json' : JSON.stringify(report))
}
`)

type Tool = 'trivy' | 'docker' | 'ansible-playbook'

/** Run the whole scan over a three-file tree, with only git and the given stubs on PATH. */
function runScan({
  without,
  template = 'services:\n  a:\n    image: x\n',
  ...env
}: { without?: Tool; template?: string; TRIVY_WRITES?: string; DOCKER_WRITES?: string }) {
  const root = repo({
    Dockerfile: 'FROM scratch\n',
    'docker-compose.yml': 'services:\n  a:\n    image: x\n',
    'deploy/ansible/templates/compose/a.j2': template,
  })
  const bin = tmpDir('container-configs-bin-')
  symlinkSync(Bun.which('git')!, join(bin, 'git'))
  if (without !== 'trivy') writeFileSync(join(bin, 'trivy'), STUB_TRIVY, { mode: 0o755 })
  if (without !== 'docker') writeFileSync(join(bin, 'docker'), STUB_DOCKER, { mode: 0o755 })
  if (without !== 'ansible-playbook') writeFileSync(join(bin, 'ansible-playbook'), STUB_ANSIBLE, { mode: 0o755 })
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
    ['ansible is not installed', { without: 'ansible-playbook' }],
    ['Trivy writes no report', { TRIVY_WRITES: 'nothing' }],
    ['the Trivy report is not JSON', { TRIVY_WRITES: 'garbage' }],
    ['KICS writes no report', { DOCKER_WRITES: 'nothing' }],
    ['the KICS report is not JSON', { DOCKER_WRITES: 'garbage' }],
  ] as const)('exits 2 when %s', (_name, over) => {
    const { exit, output } = runScan(over)
    expect(output).toContain('Container config scan could not run')
    expect(exit).toBe(2)
  })

  test('a template line that no render reads stops the scan, naming it', () => {
    const { exit, output } = runScan({ template: 'services:\n  a:\n    image: x\n    privileged: true # DROP\n' })
    expect(output).toContain('deploy/ansible/templates/compose/a.j2:4')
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
      { file: 'sip-bridge/Dockerfile', rule: 'DS-0002', severity: 'HIGH', title: 'root user', line: undefined, at: '', source: '' },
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
        source: '',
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

describe('template line markers', () => {
  const template = [
    '{# a comment',
    '   over two lines #}',
    '# a YAML comment',
    'services:',
    '{% if on %}',
    '  - {{ host }}:/data',
    '{% endif %}',
    '  image: {{ a',
    '    | default(b) }}',
    '{# a #} privileged: true {# b #}',
    '  user: root {# trailing',
    '  comment #}',
  ].join('\n')

  test('marks the start of each line that renders text, and nothing inside an expression or comment', () => {
    const { marked, lines } = markLines('a.j2', template, 3)
    expect(lines).toEqual([4, 6, 8, 10, 11])
    expect(marked.split('\n')[5]).toBe('#@3:6@  - {{ host }}:/data')
    expect(marked.split('\n')[8]).toBe('    | default(b) }}')
  })

  test.each([
    '{% if x %}privileged: true{% endif %}',
    'privileged: true{% endif %}',
    '{% if x %}privileged: true',
    '{% if a',
  ])('a statement that is not a line of its own stops the scan: %s', (line) => {
    expect(() => markLines('a.j2', `services:\n${line}\n`, 0)).toThrow('a.j2:2')
  })

  test('removing the markers gives the render back, with the template line of each rendered line', () => {
    const { content, origins, seen } = readMarkers('#@0:4@services:\n#@0:6@  - a:/data\n\n#@0:9@    #@1:2@image: x')
    expect(content).toBe('services:\n  - a:/data\n\n    image: x')
    expect(origins.map((o) => `${o?.id}:${o?.line}`)).toEqual(['0:4', '0:6', '0:6', '1:2'])
    expect(seen).toHaveLength(4)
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
    const { dockerfiles, composeFiles, templates } = discover(REPO)
    expect([...dockerfiles, ...composeFiles, ...templates].flatMap((f) => inlineMutes(f, readFileSync(join(REPO, f), 'utf8')))).toEqual([])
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
    source: '',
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

  // KICS reports every mount of a service under one search key.
  test('an exclusion naming a mount leaves another mount, and the same one writable, blocking', () => {
    const exclusion = { file: 'a.yml', rule: 'r', at: 'services.a.', source: '- /proc:/host/proc:ro', reason: 'why (#1)' }
    const mount = (source: string) => finding({ file: 'a.yml', rule: 'r', at: 'services.a.volumes', source })
    const others = [mount('- /etc:/host/etc:ro'), mount('- /proc:/host/proc')]
    const verdict = judge([mount('- /proc:/host/proc:ro'), ...others], [exclusion])
    expect(verdict.excluded).toEqual([mount('- /proc:/host/proc:ro')])
    expect(verdict.blocking).toEqual(others)
  })

  test('an exclusion that matches nothing is stale', () => {
    const exclusion = { file: 'a.yml', rule: 'r', reason: 'why (#1)' }
    expect(judge([], [exclusion]).stale).toEqual([exclusion])
  })

  test('every exclusion names a tracked file and gives a reason', () => {
    const { dockerfiles, composeFiles, templates } = discover(REPO)
    for (const exclusion of EXCLUSIONS) {
      expect([...dockerfiles, ...composeFiles, ...templates]).toContain(exclusion.file)
      expect(exclusion.reason.length).toBeGreaterThan(40)
    }
  })
})

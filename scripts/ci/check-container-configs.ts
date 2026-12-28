#!/usr/bin/env bun
/**
 * Misconfiguration scan of every tracked Dockerfile (Trivy), compose file and
 * Ansible Compose template (KICS), for security-audit.yml (#3920, #3924).
 *
 * Trivy has no compose checks: it read `deploy/docker/` and reported only the
 * Dockerfiles in it. KICS recognises a compose file only when an `image:` or
 * `build:` line follows `services:`, and skips the rest (7 of 12 overlay files)
 * while exiting 0. So neither scanner is trusted to say what it read: the file
 * list comes from git, and each report is checked against it.
 *
 * A template is not YAML until rendered, so the scanner reads what Ansible makes
 * of it under each of SCENARIOS. A render can silently leave part of a template
 * out (a branch no scenario takes), so every line that renders text carries a
 * marker in a staged copy, and a line whose marker appears in no output stops the
 * scan. The markers map a finding back to its template line, and are removed
 * before scanning.
 *
 * Both scanners judge with rules fixed by what is pinned: KICS by the image
 * digest, Trivy by its binary (no check bundle is fetched or read from a cache).
 *
 * Exit codes: 0 clean, 1 a CRITICAL/HIGH finding, a stale exclusion or an inline
 * mute comment, 2 the scan could not be completed: a tracked file was not
 * scanned, a scanner is missing or failed, its report is missing or unreadable,
 * or this script failed.
 *
 *   bun scripts/ci/check-container-configs.ts [--sarif <path>]
 *
 * Needs `docker`, `trivy` and `ansible-playbook` on PATH.
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { spawnGit } from '../lib/git-ancestry'

/** Pinned by digest: the tags of this image were overwritten upstream in April 2026. */
export const KICS_IMAGE =
  'checkmarx/kics:v2.2.3-alpine@sha256:a92e4214a9c20a42d08330de7cf993944ccc7c1520c427dc43812bf4708b933c'

const BLOCKING = new Set(['CRITICAL', 'HIGH'])

export interface Exclusion {
  file: string
  /** Trivy check ID or KICS query ID. */
  rule: string
  /** Prefix of the KICS search key; omit for Dockerfiles. */
  at?: string
  /**
   * The rendered line the finding must be on, for templates. A volume rule reports
   * every mount of a service under one search key, so the exact mount string is
   * what keeps another mount, or the same one made writable, blocking.
   */
  source?: string
  reason: string
}

const socketProxy = (rule: string, what: string): Exclusion => ({
  file: 'deploy/docker/docker-compose.production.yml',
  rule,
  at: 'services.docker-socket-proxy.',
  reason: `${what} on the Watchtower socket proxy. #3589 removes both services; drop this entry with them.`,
})

/** KICS "Volume Has Sensitive Host Directory", accepted one mount at a time. */
function hostMounts(file: string, service: string, mounts: readonly string[], reason: string): Exclusion[] {
  return mounts.map((mount) => ({
    file,
    rule: '1c1325ff-831d-43a1-973e-839ae57dfcc0',
    at: `services.${service}.`,
    source: `- ${mount}`,
    reason,
  }))
}

/** Every accepted finding. An entry that matches nothing fails the scan. */
export const EXCLUSIONS: readonly Exclusion[] = [
  socketProxy('ae5b6871-7f45-42e0-bb4c-ab300c4d2026', 'Privileged mode'),
  socketProxy('d6355c88-1e8d-49e9-b2f2-f8a1ca12c75b', 'Docker socket mount'),
  socketProxy('1c1325ff-831d-43a1-973e-839ae57dfcc0', 'Host path mount'),
  ...hostMounts(
    'deploy/ansible/templates/compose/node-exporter.j2',
    'node-exporter',
    ['/:/rootfs:ro', '/proc:/host/proc:ro', '/sys:/host/sys:ro'],
    'Read-only; node-exporter reports the metrics of the host, which it reads from these.',
  ),
  ...hostMounts(
    'deploy/ansible/templates/compose/promtail.j2',
    'promtail',
    ['/var/log:/var/log:ro', '/var/lib/docker/containers:/var/lib/docker/containers:ro'],
    'Read-only; promtail ships the host and container logs, which live here.',
  ),
  ...['deploy/ansible/roles/llamenos-app/templates/compose/app.j2', 'deploy/ansible/roles/llamenos/templates/docker-compose.j2'].flatMap((file) =>
    hostMounts(
      file,
      'app',
      ['/var/lib/llamenos/outage-export:/var/lib/llamenos/outage-export'],
      'The outage export (#2170): a directory holding that export only, off unless the operator names it.',
    ),
  ),
  {
    file: 'apps/desktop/linphone-sdk-linux-x86_64.Dockerfile',
    rule: 'DS-0002',
    reason: 'Runs as root only while building the SDK on a developer machine; the last stage is FROM scratch and nothing runs from it.',
  },
  ...['deploy/docker/Dockerfile', 'signal-notifier/Dockerfile', 'sip-bridge/Dockerfile'].map(
    (file): Exclusion => ({
      file,
      rule: 'DS-0001',
      reason:
        'The only untagged FROM is `FROM <stage>-${TARGETARCH}`, which names the build stage defined just above it (the per-architecture simdutf pin), not an image; every other base image in the file is pinned by digest (or is scratch).',
    }),
  ),
]

export interface Finding {
  file: string
  rule: string
  severity: string
  title: string
  line: number | undefined
  /** KICS search key (`services.<name>.<key>`); empty for Dockerfiles. */
  at: string
  /** The rendered line, trimmed, for template findings; empty otherwise. */
  source: string
}

/** The scan could not establish what it read. Never the same as "no findings". */
export class CannotScan extends Error {}

/** Trivy's own Dockerfile naming rule (pkg/fanal/analyzer/config/dockerfile). */
const DOCKERFILE = /^(dockerfile|containerfile)(\.[^.]*)?$|\.(dockerfile|containerfile)$/i
const COMPOSE_NAME = /^docker-compose.*\.ya?ml$/
const TOP_LEVEL_SERVICES = /^["']?services["']?\s*:/m

/** True for YAML with a top-level `services` mapping, whatever the file is called. */
function declaresServices(path: string, content: string): boolean {
  if (!TOP_LEVEL_SERVICES.test(content)) return false
  let parsed: unknown
  try {
    parsed = Bun.YAML.parse(content)
  } catch (error) {
    throw new CannotScan(`${path} has a top-level \`services:\` key but does not parse as YAML: ${error}`)
  }
  return [parsed].flat().some((doc) => typeof doc === 'object' && doc !== null && 'services' in doc)
}

function trackedFiles(root: string): string[] {
  const ls = spawnGit(root)(['ls-files', '-z'])
  if (ls.exitCode !== 0) throw new CannotScan(`git ls-files failed in ${root}: ${ls.stderr.trim() || ls.signal}`)
  return ls.stdout.split('\0').filter(Boolean)
}

export function discover(root: string): { dockerfiles: string[]; composeFiles: string[]; templates: string[] } {
  const tracked = trackedFiles(root)
  const dockerfiles = tracked.filter((path) => DOCKERFILE.test(basename(path)))
  const composeFiles = tracked.filter(
    (path) =>
      /\.ya?ml$/.test(path) &&
      (COMPOSE_NAME.test(basename(path)) || declaresServices(path, readFileSync(join(root, path), 'utf8'))),
  )
  const templates = tracked.filter((path) => isComposeTemplate(path, readFileSync(join(root, path), 'utf8')))
  const elsewhere = templates.filter((path) => !path.startsWith(ANSIBLE_DIR))
  if (elsewhere.length > 0) {
    throw new CannotScan(`cannot render compose templates outside ${ANSIBLE_DIR}: ${elsewhere.join(', ')}`)
  }
  if (dockerfiles.length === 0 || composeFiles.length === 0 || templates.length === 0) {
    throw new CannotScan(
      `found ${dockerfiles.length} Dockerfile(s), ${composeFiles.length} compose file(s) and ${templates.length} template(s); expected all three`,
    )
  }
  return { dockerfiles, composeFiles, templates }
}

/**
 * Broader than any one parser on purpose: KICS lowercases and takes several
 * comment prefixes, and Trivy allows sections before `ignore`
 * (`trivy:exp:<date>:ignore:<id>`).
 */
const MUTE = /kics-scan|\b(trivy|tfsec):(\S*:)?ignore/i

/** `path:line` of every comment that would mute a scanner outside EXCLUSIONS. */
export function inlineMutes(path: string, content: string): string[] {
  return content.split('\n').flatMap((line, i) => (MUTE.test(line) ? [`${path}:${i + 1}`] : []))
}

/**
 * KICS 2.2.3 treats a YAML file as compose only if an `image:`/`build:` line
 * follows `services:` (pkg/analyzer/analyzer.go). Overlay files that only
 * change ports or environment have neither. The staged copy gets a top-level
 * `x-` extension, which compose ignores and no query reads.
 */
export function withDetectionMarker(content: string): string {
  return `${content}\nx-kics-detect:\n  image: kics-detection-marker\n`
}

interface TrivyMisconfiguration {
  ID: string
  Severity: string
  Title: string
  Status: string
  CauseMetadata?: { StartLine?: number }
}
export interface TrivyReport {
  Results?: { Target: string; Class: string; Type: string; Misconfigurations?: TrivyMisconfiguration[] }[]
}

export function readTrivyReport(report: TrivyReport, dockerfiles: readonly string[]): Finding[] {
  const results = (report.Results ?? []).filter((r) => r.Class === 'config' && r.Type === 'dockerfile')
  const scanned = new Set(results.map((r) => r.Target))
  const missed = dockerfiles.filter((file) => !scanned.has(file))
  if (missed.length > 0) throw new CannotScan(`Trivy did not scan: ${missed.join(', ')}`)
  return results.flatMap((r) =>
    (r.Misconfigurations ?? [])
      .filter((m) => m.Status === 'FAIL')
      .map((m) => ({ file: r.Target, rule: m.ID, severity: m.Severity, title: m.Title, line: m.CauseMetadata?.StartLine, at: '', source: '' })),
  )
}

export interface KicsReport {
  files_scanned: number
  files_parsed: number
  files_failed_to_scan: number
  queries_total: number
  queries_failed_to_execute: number
  queries: { query_id: string; query_name: string; severity: string; files: { line: number; search_key: string }[] }[]
}

/** The report of a KICS run over exactly one compose file. */
export function readKicsReport(report: KicsReport, file: string): Finding[] {
  const { files_scanned, files_parsed, files_failed_to_scan, queries_total, queries_failed_to_execute } = report
  if (files_scanned !== 1 || files_parsed !== 1 || files_failed_to_scan !== 0 || !(queries_total > 0) || queries_failed_to_execute !== 0) {
    throw new CannotScan(
      `KICS did not scan ${file}: ${JSON.stringify({ files_scanned, files_parsed, files_failed_to_scan, queries_total, queries_failed_to_execute })}`,
    )
  }
  return report.queries.flatMap((q) =>
    q.files.map((hit) => ({ file, rule: q.query_id, severity: q.severity, title: q.query_name, line: hit.line, at: hit.search_key, source: '' })),
  )
}

const covers = (e: Exclusion, f: Finding): boolean =>
  e.file === f.file && e.rule === f.rule && f.at.startsWith(e.at ?? '') && (e.source === undefined || f.source === e.source)

export function judge(findings: readonly Finding[], exclusions: readonly Exclusion[]) {
  const isExcluded = (f: Finding) => exclusions.some((e) => covers(e, f))
  const open = findings.filter((f) => !isExcluded(f))
  return {
    blocking: open.filter((f) => BLOCKING.has(f.severity)),
    reported: open.filter((f) => !BLOCKING.has(f.severity)),
    excluded: findings.filter(isExcluded),
    stale: exclusions.filter((e) => !findings.some((f) => covers(e, f))),
  }
}

// ─── Ansible Compose templates (#3924) ───────────────────────

export const ANSIBLE_DIR = 'deploy/ansible/'

const PINNED_EXAMPLE = `registry.example.org/llamenos@sha256:${'0'.repeat(64)}`

/** Values a role's tasks set during a deployment, which no vars file holds. */
const SET_BY_TASKS = {
  llamenos_app_image: PINNED_EXAMPLE,
  // roles/llamenos-asterisk/tasks/main.yml
  _sip_bridge_image: PINNED_EXAMPLE,
  // roles/llamenos-caddy/tasks/placement.yml
  _caddy_serves_app: true,
}

/**
 * Values on top of vars.example.yml and the role defaults. Placeholders only:
 * what an operator's own values would do is not judged here. Between them the
 * scenarios must take every branch of every template.
 */
export const SCENARIOS: Readonly<Record<string, Record<string, unknown>>> = {
  // A single host with the optional features off.
  minimal: {
    ...SET_BY_TASKS,
    llamenos_disk_encrypted: false,
    turn_listening_ip: '127.0.0.1',
  },
  // Every optional feature on.
  everything: {
    ...SET_BY_TASKS,
    llamenos_disk_encrypted: true,
    llamenos_update_server_enabled: true,
    observability_enabled: true,
    kamailio_enabled: true,
    llamenos_ntfy_enabled: true,
    healthcheck_ntfy_token: 'example-healthcheck-ntfy-token',
    llamenos_coturn_enabled: true,
    turn_listening_ip: '192.0.2.10',
    turn_relay_ip: '192.0.2.11',
    turn_external_ip: '198.51.100.10',
    app_environment: 'staging',
    dev_routes_enabled: true,
    outage_export_dir: '/var/lib/llamenos/outage-export',
  },
}

const TEMPLATE_NAME = /\.(j2|jinja2?)$/

/** A template in a `compose/` directory, named like a compose file, or declaring services. */
export function isComposeTemplate(path: string, content: string): boolean {
  if (!TEMPLATE_NAME.test(path)) return false
  return /(^|\/)compose\//.test(path) || basename(path).startsWith('docker-compose') || /^["']?services["']?\s*:/m.test(content)
}

/** `_name.j2` is only rendered through the templates that look it up. */
export const isPartial = (path: string): boolean => basename(path).startsWith('_')

const MARKER = /#@(\d+):(\d+)@/g
/** A Jinja statement that is the whole line. */
const STATEMENT_LINE = /^\s*\{%(?:(?!%\}).)*%\}\s*$/

/**
 * Puts a marker at the start of every line that renders text, so the marker is
 * output exactly when the block around the line is taken. A statement sharing a
 * line with text would defeat that (`{% if x %}privileged: true{% endif %}`
 * renders its marker either way), so it stops the scan.
 */
export function markLines(path: string, content: string, id: number): { marked: string; lines: number[] } {
  // Comments blanked, line structure kept: what is left is statements, expressions and text.
  const code = content.replace(/\{#[\s\S]*?#\}/g, (comment) => comment.replace(/[^\n]/g, '')).split('\n')
  const lines: number[] = []
  let inExpression = 0
  const marked = content.split('\n').map((line, i) => {
    const text = (code[i] ?? '').trim()
    const startsInside = inExpression > 0
    // A dict literal closes more braces than it opens; never go below zero.
    inExpression = Math.max(0, inExpression + (text.match(/\{\{/g)?.length ?? 0) - (text.match(/\}\}/g)?.length ?? 0))
    if (text.includes('{%') && !STATEMENT_LINE.test(text)) {
      throw new CannotScan(`${path}:${i + 1}: put the Jinja statement on a line of its own, so the scan can tell what it renders`)
    }
    if (startsInside || text === '' || text.startsWith('#') || STATEMENT_LINE.test(text)) return line
    lines.push(i + 1)
    return `#@${id}:${i + 1}@${line}`
  })
  return { marked: marked.join('\n'), lines }
}

export interface Origin {
  id: number
  line: number
}

/** The rendered text without markers, and for each of its lines the template line it came from. */
export function readMarkers(rendered: string): { content: string; origins: (Origin | undefined)[]; seen: Origin[] } {
  const seen: Origin[] = []
  let last: Origin | undefined
  const origins: (Origin | undefined)[] = []
  const content = rendered.split('\n').map((line) => {
    const here = [...line.matchAll(MARKER)].map((m) => ({ id: Number(m[1]), line: Number(m[2]) }))
    seen.push(...here)
    // The last one is the innermost: a lookup's own marker precedes the partial's.
    last = here.at(-1) ?? last
    origins.push(last)
    return line.replace(MARKER, '')
  })
  return { content: content.join('\n'), origins, seen }
}

// ─── Scanners ────────────────────────────────────────────────

function exec(cmd: string[], cwd: string, okExits: readonly number[] = [0]): void {
  const res = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' })
  if (res.exitCode === null || !okExits.includes(res.exitCode)) {
    throw new CannotScan(
      `\`${cmd.join(' ')}\` exited ${res.exitCode ?? res.signalCode}:\n${res.stdout.toString()}${res.stderr.toString()}`,
    )
  }
}

/** KICS exits 0 when clean and 20-60 by the highest severity found; anything else is a failed run. */
const KICS_EXITS = [0, 20, 30, 40, 50, 60]

function stage(root: string, dir: string, files: readonly string[], transform: (content: string) => string): void {
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), transform(readFileSync(join(root, file), 'utf8')))
  }
}

function scanDockerfiles(root: string, work: string, dockerfiles: readonly string[]) {
  const dir = join(work, 'dockerfiles')
  stage(root, dir, dockerfiles, (content) => content)
  const json = join(work, 'trivy.json')
  // Trivy otherwise fetches its checks from a mutable tag. --skip-check-update
  // alone still loads a bundle an earlier run cached, so the cache is new too.
  const pinned = ['--skip-check-update', '--cache-dir', join(work, 'trivy-cache')]
  // Run from the staged tree, so the repo's .trivyignore cannot mute a finding.
  exec(['trivy', 'config', '--quiet', ...pinned, '--misconfig-scanners', 'dockerfile', '--format', 'json', '--output', json, '.'], dir)
  const report: TrivyReport = JSON.parse(readFileSync(json, 'utf8'))
  return { report, findings: readTrivyReport(report, dockerfiles) }
}

/** One compose file under `src`, as KICS reports it. `name` keeps the report files apart. */
function runKics(src: string, out: string, file: string, name: string): KicsReport {
  const user = `${process.getuid?.()}:${process.getgid?.()}`
  mkdirSync(out, { recursive: true })
  exec(
    [
      'docker', 'run', '--rm', '--network=none', '--user', user,
      '-v', `${src}:/src:ro`, '-v', `${out}:/out`, KICS_IMAGE,
      // Secrets are gitleaks' job (required check, every commit); KICS's
      // secret rules match `${VAR}` interpolation and throwaway test values.
      'scan', '--ci', '--disable-secrets', '-t', 'DockerCompose', '-p', `/src/${file}`,
      '-o', '/out', '--output-name', name, '--report-formats', 'json',
    ],
    src,
    KICS_EXITS,
  )
  return JSON.parse(readFileSync(join(out, `${name}.json`), 'utf8'))
}

function scanComposeFiles(root: string, work: string, composeFiles: readonly string[]): Finding[] {
  const src = join(work, 'compose')
  stage(root, src, composeFiles, withDetectionMarker)
  return composeFiles.flatMap((file, i) => readKicsReport(runKics(src, join(work, 'kics'), file, `${i}`), file))
}

/**
 * Renders every template under every scenario from a marked copy of the Ansible
 * tree, scans each output, and reports findings at their template lines.
 */
function scanTemplates(root: string, work: string, templates: readonly string[]): Finding[] {
  const tree = join(work, 'ansible')
  const ansible = trackedFiles(root).filter((path) => path.startsWith(ANSIBLE_DIR))
  stage(root, tree, ansible, (content) => content)
  const inTree = (path: string) => path.slice(ANSIBLE_DIR.length)
  const marked = templates.map((path, id) => {
    const { marked, lines } = markLines(path, readFileSync(join(root, path), 'utf8'), id)
    writeFileSync(join(tree, path), marked)
    return { path, lines, seen: new Set<number>() }
  })

  const out = join(work, 'rendered')
  const scanned = join(work, 'templates')
  const roleDefaults = ansible.map(inTree).filter((path) => /^roles\/[^/]+\/defaults\/main\.yml$/.test(path))
  const renders = templates
    .filter((path) => !isPartial(path))
    .map((path) => ({ path, src: inTree(path), dest: `${inTree(path).replace(/\.[^./]+$/, '')}.yml` }))

  // Keyed by what is scanned: most templates render the same under every scenario.
  const outputs = new Map<string, { file: string; content: string; lines: (Origin | undefined)[]; template: string; scenario: string }>()
  for (const [scenario, values] of Object.entries(SCENARIOS)) {
    for (const { dest } of renders) mkdirSync(dirname(join(out, scenario, dest)), { recursive: true })
    const vars = { ...values, role_defaults: roleDefaults, renders, render_dir: join(out, scenario) }
    exec(
      [
        'ansible-playbook', '-i', 'localhost,', 'playbooks/render-compose-templates.yml',
        // Later wins: a scenario overrides the example vars.
        '-e', '@vars.example.yml', '-e', JSON.stringify(vars),
      ],
      join(tree, ANSIBLE_DIR),
    )
    for (const { path, dest } of renders) {
      const { content, origins: lines, seen } = readMarkers(readFileSync(join(out, scenario, dest), 'utf8'))
      for (const { id, line } of seen) marked[id]?.seen.add(line)
      const key = `${path}\0${content}`
      if (outputs.has(key)) continue
      const file = `${scenario}/${dest}`
      mkdirSync(dirname(join(scanned, file)), { recursive: true })
      writeFileSync(join(scanned, file), withDetectionMarker(content))
      outputs.set(key, { file, content, lines, template: path, scenario })
    }
  }

  const unread = marked.flatMap(({ path, lines, seen }) => lines.filter((line) => !seen.has(line)).map((line) => `${path}:${line}`))
  if (unread.length > 0) {
    throw new CannotScan(
      `no scenario renders these template lines; add the values that do to SCENARIOS (scripts/ci/check-container-configs.ts):${unread.join(', ')}`,
    )
  }

  const findings = new Map<string, Finding>()
  for (const [i, { file, content, lines, template, scenario }] of [...outputs.values()].entries()) {
    const rendered = content.split('\n')
    const report = runKics(scanned, join(work, 'kics-templates'), file, `${i}`)
    for (const finding of readKicsReport(report, `${template} (${scenario} scenario)`)) {
      const origin = lines[(finding.line ?? 1) - 1]
      const at = {
        ...finding,
        file: (origin && marked[origin.id]?.path) || template,
        line: origin?.line,
        source: rendered[(finding.line ?? 1) - 1]?.trim() ?? '',
      }
      // The same finding in two scenarios is one finding; two mounts of one service are two.
      findings.set(`${at.file}|${at.line}|${at.rule}|${at.at}|${at.source}`, at)
    }
  }
  return [...findings.values()]
}

/** SARIF of the Dockerfile findings that are not excluded, for code scanning. */
function writeSarif(work: string, report: TrivyReport, path: string): void {
  const open: TrivyReport = {
    ...report,
    Results: report.Results?.map((r) => ({
      ...r,
      Misconfigurations: r.Misconfigurations?.filter(
        (m) => !EXCLUSIONS.some((e) => e.file === r.Target && e.rule === m.ID),
      ),
    })),
  }
  const filtered = join(work, 'trivy-open.json')
  writeFileSync(filtered, JSON.stringify(open))
  exec(['trivy', 'convert', '--quiet', '--format', 'sarif', '--severity', 'CRITICAL,HIGH,MEDIUM', '--output', path, filtered], process.cwd())
}

const where = (f: Finding): string => `${f.file}${f.line ? `:${f.line}` : ''}`

function summarise(files: readonly string[], verdict: ReturnType<typeof judge>): string {
  const count = (list: readonly Finding[], file: string) => list.filter((f) => f.file === file).length
  return [
    `### Container config scan: ${files.length} files`,
    '',
    '| File | Blocking | Excluded | Report only |',
    '|---|---|---|---|',
    ...files.map((f) => `| ${f} | ${count(verdict.blocking, f)} | ${count(verdict.excluded, f)} | ${count(verdict.reported, f)} |`),
    '',
  ].join('\n')
}

export function run(root: string, sarif: string | undefined, log: (line: string) => void = console.log): 0 | 1 | 2 {
  const work = mkdtempSync(join(tmpdir(), 'container-configs-'))
  try {
    const { dockerfiles, composeFiles, templates } = discover(root)
    const files = [...dockerfiles, ...composeFiles, ...templates]
    const mutes = files.flatMap((f) => inlineMutes(f, readFileSync(join(root, f), 'utf8')))

    log(`Scanning ${dockerfiles.length} Dockerfile(s) with Trivy:\n${dockerfiles.map((f) => `  ${f}`).join('\n')}`)
    const trivy = scanDockerfiles(root, work, dockerfiles)
    log(`Scanning ${composeFiles.length} compose file(s) with KICS:\n${composeFiles.map((f) => `  ${f}`).join('\n')}`)
    const compose = scanComposeFiles(root, work, composeFiles)
    log(`Rendering and scanning ${templates.length} compose template(s) with KICS:\n${templates.map((f) => `  ${f}`).join('\n')}`)
    const verdict = judge([...trivy.findings, ...compose, ...scanTemplates(root, work, templates)], EXCLUSIONS)
    if (sarif) writeSarif(work, trivy.report, sarif)

    const summary = summarise(files, verdict)
    log(summary)
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
    for (const f of verdict.reported) log(`report-only ${f.severity} ${where(f)} ${f.rule} ${f.title} ${f.at}`)
    for (const f of verdict.blocking) log(`::error file=${f.file},line=${f.line ?? 1}::${f.severity} ${f.rule} ${f.title} ${f.at} ${f.source}`)
    for (const e of verdict.stale) {
      log(`::error::Stale exclusion: ${e.rule}${e.source ? ` \`${e.source}\`` : ''} in ${e.file} matches no finding. Remove it from scripts/ci/check-container-configs.ts.`)
    }
    for (const at of mutes) {
      log(`::error::Inline mute comment at ${at}. Accept a finding in EXCLUSIONS (scripts/ci/check-container-configs.ts), with a reason.`)
    }
    if (verdict.blocking.length + verdict.stale.length + mutes.length > 0) return 1
    log(`No CRITICAL/HIGH findings in ${files.length} files.`)
    return 0
  } catch (error) {
    // Anything thrown means no verdict was reached: exit 1 would read as "findings".
    const why = error instanceof CannotScan ? error.message : error instanceof Error ? error.stack : String(error)
    log(`::error::Container config scan could not run: ${why}`)
    return 2
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const flag = process.argv.indexOf('--sarif')
  const sarif = flag === -1 ? undefined : resolve(process.argv[flag + 1])
  process.exit(run(join(import.meta.dir, '..', '..'), sarif))
}

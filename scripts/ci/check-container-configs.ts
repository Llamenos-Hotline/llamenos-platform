#!/usr/bin/env bun
/**
 * Misconfiguration scan of every tracked Dockerfile (Trivy) and compose file
 * (KICS), for security-audit.yml (#3920).
 *
 * Trivy has no compose checks: it read `deploy/docker/` and reported only the
 * Dockerfiles in it. KICS recognises a compose file only when an `image:` or
 * `build:` line follows `services:`, and skips the rest (7 of 12 overlay files)
 * while exiting 0. So neither scanner is trusted to say what it read: the file
 * list comes from git, and each report is checked against it.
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
 * Needs `docker` and `trivy` on PATH.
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
  reason: string
}

const socketProxy = (rule: string, what: string): Exclusion => ({
  file: 'deploy/docker/docker-compose.production.yml',
  rule,
  at: 'services.docker-socket-proxy.',
  reason: `${what} on the Watchtower socket proxy. #3589 removes both services; drop this entry with them.`,
})

/** Every accepted finding. An entry that matches nothing fails the scan. */
export const EXCLUSIONS: readonly Exclusion[] = [
  socketProxy('ae5b6871-7f45-42e0-bb4c-ab300c4d2026', 'Privileged mode'),
  socketProxy('d6355c88-1e8d-49e9-b2f2-f8a1ca12c75b', 'Docker socket mount'),
  socketProxy('1c1325ff-831d-43a1-973e-839ae57dfcc0', 'Host path mount'),
  {
    file: 'apps/desktop/linphone-sdk-linux-x86_64.Dockerfile',
    rule: 'DS-0002',
    reason: 'Runs as root only while building the SDK on a developer machine; the last stage is FROM scratch and nothing runs from it.',
  },
  {
    file: 'scripts/iso-builder/Dockerfile',
    rule: 'DS-0002',
    reason: 'Local, short-lived ISO build tool that writes to bind mounts; never deployed or published. #3925 tracks running it unprivileged.',
  },
]

export interface Finding {
  file: string
  rule: string
  severity: string
  title: string
  line: number | undefined
  /** KICS search key (`services.<name>.<key>`); empty for Dockerfiles. */
  at: string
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

export function discover(root: string): { dockerfiles: string[]; composeFiles: string[] } {
  const ls = spawnGit(root)(['ls-files', '-z'])
  if (ls.exitCode !== 0) throw new CannotScan(`git ls-files failed in ${root}: ${ls.stderr.trim() || ls.signal}`)
  const tracked = ls.stdout.split('\0').filter(Boolean)
  const dockerfiles = tracked.filter((path) => DOCKERFILE.test(basename(path)))
  const composeFiles = tracked.filter(
    (path) =>
      /\.ya?ml$/.test(path) &&
      (COMPOSE_NAME.test(basename(path)) || declaresServices(path, readFileSync(join(root, path), 'utf8'))),
  )
  if (dockerfiles.length === 0 || composeFiles.length === 0) {
    throw new CannotScan(`found ${dockerfiles.length} Dockerfile(s) and ${composeFiles.length} compose file(s); expected both`)
  }
  return { dockerfiles, composeFiles }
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
      .map((m) => ({ file: r.Target, rule: m.ID, severity: m.Severity, title: m.Title, line: m.CauseMetadata?.StartLine, at: '' })),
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
    q.files.map((hit) => ({ file, rule: q.query_id, severity: q.severity, title: q.query_name, line: hit.line, at: hit.search_key })),
  )
}

const covers = (e: Exclusion, f: Finding): boolean =>
  e.file === f.file && e.rule === f.rule && f.at.startsWith(e.at ?? '')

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

function scanComposeFiles(root: string, work: string, composeFiles: readonly string[]): Finding[] {
  const src = join(work, 'compose')
  const out = join(work, 'kics')
  stage(root, src, composeFiles, withDetectionMarker)
  mkdirSync(out)
  const user = `${process.getuid?.()}:${process.getgid?.()}`
  return composeFiles.flatMap((file, i) => {
    exec(
      [
        'docker', 'run', '--rm', '--network=none', '--user', user,
        '-v', `${src}:/src:ro`, '-v', `${out}:/out`, KICS_IMAGE,
        // Secrets are gitleaks' job (required check, every commit); KICS's
        // secret rules match `${VAR}` interpolation and throwaway test values.
        'scan', '--ci', '--disable-secrets', '-t', 'DockerCompose', '-p', `/src/${file}`,
        '-o', '/out', '--output-name', `${i}`, '--report-formats', 'json',
      ],
      root,
      KICS_EXITS,
    )
    return readKicsReport(JSON.parse(readFileSync(join(out, `${i}.json`), 'utf8')), file)
  })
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
    const { dockerfiles, composeFiles } = discover(root)
    const files = [...dockerfiles, ...composeFiles]
    const mutes = files.flatMap((f) => inlineMutes(f, readFileSync(join(root, f), 'utf8')))

    log(`Scanning ${dockerfiles.length} Dockerfile(s) with Trivy:\n${dockerfiles.map((f) => `  ${f}`).join('\n')}`)
    const trivy = scanDockerfiles(root, work, dockerfiles)
    log(`Scanning ${composeFiles.length} compose file(s) with KICS:\n${composeFiles.map((f) => `  ${f}`).join('\n')}`)
    const verdict = judge([...trivy.findings, ...scanComposeFiles(root, work, composeFiles)], EXCLUSIONS)
    if (sarif) writeSarif(work, trivy.report, sarif)

    const summary = summarise(files, verdict)
    log(summary)
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
    for (const f of verdict.reported) log(`report-only ${f.severity} ${where(f)} ${f.rule} ${f.title} ${f.at}`)
    for (const f of verdict.blocking) log(`::error file=${f.file},line=${f.line ?? 1}::${f.severity} ${f.rule} ${f.title} ${f.at}`)
    for (const e of verdict.stale) {
      log(`::error::Stale exclusion: ${e.rule} in ${e.file} matches no finding. Remove it from scripts/ci/check-container-configs.ts.`)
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

#!/usr/bin/env bun
/**
 * `bun run prepush [<proposed PR title>]` — the PR-head checks that reviewed PRs
 * keep failing after review (#4058), run before the push instead of after it.
 *
 * It decides nothing itself. Each check is a command CI already runs, chosen by the
 * flags `.github/scripts/detect-changed-platforms.sh` derives from the branch's own
 * changed files, and the same step conditions `ci.yml` uses:
 *
 *   i18n               locales changed  -> `i18n:untranslated`, `i18n:validate:all`
 *   orchestrator audit not docs-only    -> the fleet-wide project (ci-tooling-inputs,
 *                                          ios-isolation, guards, ...)
 *                      `orchestrator`   -> the fleet-narrow project too
 *   title              always           -> `notes-scope.ts check-pr`, the release-notes
 *                                          scope gate, on the title the squash commit
 *                                          will carry
 *
 * The title is the first argument, else the open PR's (`gh pr view`), else the HEAD
 * commit's subject (what `gh pr create --fill` will use).
 *
 * Every check runs even when an earlier one failed, and each failure is repeated at
 * the end with its fix. Exit 0: nothing failed. Exit 1: a check failed. Exit 2: the
 * base could not be resolved, so nothing was judged.
 *
 * The changes judged are the working tree against `merge-base(HEAD, origin/main)`,
 * untracked files included. The title gate reads commits, so commit first.
 */
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { cleanupTmpDirs, tmpDir } from '../tests/helpers/tmp'

const ROOT = resolve(import.meta.dir, '..')
const BASE = 'origin/main'

export interface Check {
  name: string
  cmd: string[]
  env?: Record<string, string>
  /** What to do when it fails. The check's own output says what is wrong. */
  hint: string
}

/** The detector's `key=value` lines, as a map. A missing key reads as unset, never as "false". */
export function parseFlags(output: string): Map<string, string> {
  const flags = new Map<string, string>()
  for (const line of output.split('\n')) {
    const eq = line.indexOf('=')
    if (eq > 0) flags.set(line.slice(0, eq), line.slice(eq + 1).trim())
  }
  return flags
}

const LOCALES_PREFIX = 'packages/i18n/locales/'
const VITEST = ['bunx', 'vitest', 'run', '--config', 'vitest.orchestrator.config.ts']

/**
 * The checks this branch needs. A flag the detector did not emit, or emitted as
 * anything but `false`, runs its check: a skip is only ever the detector saying so,
 * as in ci.yml (#3800).
 */
export function planChecks(input: { changedFiles: readonly string[]; flags: ReadonlyMap<string, string>; title: string; bodyFile: string }): Check[] {
  const { changedFiles, flags, title, bodyFile } = input
  const checks: Check[] = []
  if (changedFiles.some((file) => file.startsWith(LOCALES_PREFIX))) {
    checks.push(
      {
        name: 'i18n:untranslated',
        cmd: ['bun', 'run', 'i18n:untranslated', '--', '--base', BASE],
        hint:
          'A locale value this change adds or alters is verbatim English. Translate it in that locale; only a ' +
          'value that is correct in English (a brand, a protocol term) goes in that locale\'s `_same_as_en`. ' +
          '`deferred.json` does not excuse new debt (packages/i18n/tools/untranslated.ts).',
      },
      {
        name: 'i18n:validate:all',
        cmd: ['bun', 'run', 'i18n:validate:all'],
        hint: 'A key is missing from a locale, or a platform source names a key en.json lacks. Run `bun run i18n:codegen` after editing locales.',
      },
    )
  }
  if (flags.get('docs_only') !== 'true' || flags.get('orchestrator') === 'true') {
    checks.push({
      name: 'orchestrator audits (fleet-wide)',
      cmd: [...VITEST, '--project', 'fleet-wide'],
      hint:
        'ci-tooling-inputs.test.ts: a script, action or test reads a file the narrowed CI run does not schedule — name the file in ' +
        'the matching *_RE of .github/scripts/detect-changed-platforms.sh, or stop reading it. ' +
        'ios-isolation.test.ts: a script an iOS job runs is not in IOS_GATE_HARNESS / IOS_GATE_BUN_SCRIPTS (orchestrator/src/ios-isolation.ts).',
    })
  }
  if (flags.get('orchestrator') !== 'false') {
    checks.push({
      name: 'orchestrator audits (fleet-narrow)',
      cmd: [...VITEST, '--project', 'fleet-narrow'],
      hint: 'A fleet orchestrator test failed; the output above names it.',
    })
  }
  checks.push({
    name: 'release-notes scope (PR title)',
    cmd: ['bun', 'scripts/release/notes-scope.ts', 'check-pr', BASE, 'HEAD'],
    env: { PR_TITLE: title, PR_BODY_FILE: bodyFile },
    hint:
      `The title "${title.trim()}" does not fit what this branch changes: \`feat\`/\`fix\`/\`perf\` over a diff that ships nothing, ` +
      'or `chore`/`ci`/`test`/`docs`/`build` over one that ships. Edit the PR title (scripts/release/notes-scope.ts). ' +
      '"holds no commits" means nothing is committed yet: commit first.',
  })
  return checks
}

export interface Outcome {
  failed: Check[]
}

/** Runs every check, none skipped because another failed, and reports each failure with its fix. */
export function runChecks(checks: readonly Check[], exec: (check: Check) => number, log: (line: string) => void = console.error): Outcome {
  const failed: Check[] = []
  for (const check of checks) {
    log(`\n▶ ${check.name}`)
    if (exec(check) !== 0) {
      failed.push(check)
      log(`✖ ${check.name}`)
    } else {
      log(`✔ ${check.name}`)
    }
  }
  if (failed.length > 0) {
    log(`\n${failed.length} of ${checks.length} pre-push checks failed:`)
    for (const check of failed) log(`\n  ✖ ${check.name}\n    fix: ${check.hint}`)
  } else {
    log(`\nAll ${checks.length} pre-push checks passed.`)
  }
  return { failed }
}

function sh(cmd: string[], opts: { env?: Record<string, string>; inherit?: boolean; input?: string } = {}) {
  const r = spawnSync(cmd[0], cmd.slice(1), {
    cwd: ROOT,
    env: { ...process.env, ...opts.env },
    input: opts.input,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: opts.inherit ? 'inherit' : [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  })
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

function gitOut(...args: string[]): string {
  const r = sh(['git', ...args])
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`)
  return r.stdout
}

/** `gh pr view --json title,body` output, or null when it is not that JSON (gh can exit 0 and still print a notice). */
export function parsePrView(stdout: string): { title: string; body: string } | null {
  try {
    const parsed: unknown = JSON.parse(stdout)
    if (typeof parsed !== 'object' || parsed === null) return null
    const { title, body } = parsed as { title?: unknown; body?: unknown }
    return typeof title === 'string' ? { title, body: typeof body === 'string' ? body : '' } : null
  } catch {
    return null
  }
}

interface TitleSources {
  prView: () => { status: number; stdout: string }
  headSubject: () => string
}

const liveTitleSources: TitleSources = {
  prView: () => sh(['gh', 'pr', 'view', '--json', 'title,body']),
  headSubject: () => gitOut('log', '-1', '--format=%s', 'HEAD').trim(),
}

export function resolveTitle(arg: string | undefined, sources: TitleSources = liveTitleSources): { title: string; body: string; from: string } {
  if (arg !== undefined && arg.trim() !== '') return { title: arg, body: '', from: 'the argument' }
  const pr = sources.prView()
  const parsed = pr.status === 0 ? parsePrView(pr.stdout) : null
  if (parsed) return { ...parsed, from: 'the open PR' }
  return { title: sources.headSubject(), body: '', from: 'the HEAD commit subject (pass a title to override)' }
}

function main(): number {
  const fetched = sh(['git', 'fetch', '--quiet', '--no-tags', 'origin', 'main'])
  if (fetched.status !== 0) console.error(`warning: could not fetch origin/main, judging against the local copy: ${fetched.stderr.trim()}`)
  let mergeBase: string
  try {
    mergeBase = gitOut('merge-base', 'HEAD', BASE).trim()
  } catch (e) {
    console.error(`Cannot resolve merge-base(HEAD, ${BASE}); nothing was judged. ${(e as Error).message}`)
    return 2
  }
  const changedFiles = [
    ...gitOut('diff', '--name-only', '--no-renames', mergeBase).split('\n'),
    ...gitOut('ls-files', '--others', '--exclude-standard').split('\n'),
  ].filter(Boolean)
  // The detector reads the changed-file list on stdin.
  const detected = sh(['bash', '.github/scripts/detect-changed-platforms.sh'], { input: changedFiles.join('\n') + '\n' })
  if (detected.status !== 0) {
    console.error(`detect-changed-platforms.sh failed; nothing was judged.\n${detected.stderr}`)
    return 2
  }

  const { title, body, from } = resolveTitle(process.argv[2])
  console.error(`base ${BASE} @ ${mergeBase.slice(0, 9)}, ${changedFiles.length} changed file(s); title from ${from}: "${title.trim()}"`)
  const dir = tmpDir('prepush-')
  try {
    const bodyFile = join(dir, 'pr-body.md')
    writeFileSync(bodyFile, body)
    const checks = planChecks({ changedFiles, flags: parseFlags(detected.stdout), title, bodyFile })
    const { failed } = runChecks(checks, (check) => sh(check.cmd, { env: check.env, inherit: true }).status)
    return failed.length === 0 ? 0 : 1
  } finally {
    cleanupTmpDirs()
  }
}

if (import.meta.main) process.exit(main())

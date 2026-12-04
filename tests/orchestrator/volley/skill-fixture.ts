/**
 * Local stand-ins for the skill repos in `orchestrator/volley/skills.lock`:
 * one temp git repo per locked repo with a SKILL.md at every locked path,
 * and a temp "main checkout" whose `origin/main` holds the project skills.
 * No network, nothing under the real home (scratch-guard). Call only from
 * inside a test: fleet/verify runs the suite from an export with no .git.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PROJECT_REPO, readSkillLock, type SkillLock } from '../../../orchestrator/src/volley/skills.js'
import { assertScratchPath } from './scratch-guard.js'

const TEST_GIT_ENV: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }

export const gitIn = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, ...args], { env: TEST_GIT_ENV, encoding: 'utf8' }).trim()

export function writeFile(dir: string, path: string, content: string): void {
  const file = assertScratchPath(join(dir, path))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

export const skillMd = (name: string, description: string): string =>
  `---\nname: ${name}\ndescription: >\n  ${description}\n---\n\n# ${name}\n\nBody of ${name}.\n`

/** A fresh repo with one commit holding `files`; returns its sha. */
export function initRepo(dir: string, files: Record<string, string>): string {
  mkdirSync(assertScratchPath(dir), { recursive: true })
  gitIn(dir, 'init', '-q', '-b', 'main')
  gitIn(dir, 'config', 'user.name', 'Volley Test')
  gitIn(dir, 'config', 'user.email', 'volley-test@example.invalid')
  gitIn(dir, 'config', 'commit.gpgsign', 'false')
  return commitFiles(dir, files, 'initial')
}

export function commitFiles(dir: string, files: Record<string, string>, message: string): string {
  for (const [p, c] of Object.entries(files)) writeFile(dir, p, c)
  gitIn(dir, 'add', '-A')
  gitIn(dir, 'commit', '-q', '-m', message)
  return gitIn(dir, 'rev-parse', 'HEAD')
}

export interface SkillFixture {
  root: string
  /** The real lock, re-pointed at local repos and their commits. */
  lock: SkillLock
  cacheDir: string
  mainCheckout: string
  cleanup: () => void
}

/** Every skill in the real lock, served from local repos. */
export function skillFixture(): SkillFixture {
  const real = readSkillLock()
  const root = assertScratchPath(mkdtempSync(join(tmpdir(), 'volley-skills-')))
  const filesFor = (repo: string): Record<string, string> => Object.fromEntries(
    Object.entries(real.skills).filter(([, s]) => s.repo === repo)
      .map(([name, s]) => [`${s.path}/SKILL.md`, skillMd(name, `Use when testing ${name}.`)]),
  )
  const repos: SkillLock['repos'] = {}
  for (const key of Object.keys(real.repos)) {
    const dir = join(root, 'upstream', key)
    repos[key] = { url: `file://${dir}`, commit: initRepo(dir, { ...filesFor(key), 'README.md': `${key}\n` }) }
  }
  const mainCheckout = join(root, 'main')
  const mainSha = initRepo(mainCheckout, filesFor(PROJECT_REPO))
  gitIn(mainCheckout, 'update-ref', 'refs/remotes/origin/main', mainSha)
  return {
    root, mainCheckout,
    lock: { repos, skills: real.skills },
    cacheDir: join(root, 'cache'),
    cleanup: () => rmSync(assertScratchPath(root), { recursive: true, force: true }),
  }
}

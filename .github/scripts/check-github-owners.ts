/**
 * Refuses a github.com/<owner>/ link under deploy/, docs/ or site/ whose owner is not on
 * the allowlist below (#3582). These are the trees people copy commands and addresses from.
 *
 *   bun .github/scripts/check-github-owners.ts [--root DIR]
 *
 * Exit 0: every owner is allowed. 1: a link names an owner not on the allowlist.
 * 2: the tree could not be checked. Node built-ins only, so it needs no `bun install`.
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'

const GUARDED = ['deploy', 'docs', 'site']

/** Add an owner here, in the PR that first links to it, after confirming it is the intended one. */
const ALLOWED_OWNERS = [
  // This project
  'Llamenos-Hotline',
  'rhonda-rodododo',
  // Third parties the docs and build files link to
  'bbernhard',
  'BelledonneCommunications',
  'casey',
  'cloudflare',
  'flathub',
  'go-jose',
  'googlefonts',
  'hoytech',
  'JetBrains',
  'mholt',
  'NVIDIA',
  'orhun',
  'oven-sh',
  'rsms',
  'spantaleev',
  'Tecnativa',
  'twilio',
]

// The host github.com itself (optionally www.), not docs.github.com or a longer name; then
// either the scp form `host:owner` or a path, with an optional port. A placeholder such as
// <owner> or ${REPO} does not start with an owner character, so it is not matched.
const LINK = /(?<![A-Za-z0-9.-])(?:www\.)?github\.com(?::(?!\d+\/)|(?::\d+)?\/)([A-Za-z0-9-]+)/gi

function fail(message: string): never {
  console.error(`check-github-owners: ${message}`)
  process.exit(2)
}

const args = process.argv.slice(2)
const root =
  args.length === 0
    ? resolve(import.meta.dir, '../..')
    : args.length === 2 && args[0] === '--root'
      ? resolve(args[1] ?? '')
      : fail('usage: check-github-owners.ts [--root DIR]')

let tracked: string[]
try {
  tracked = execFileSync('git', ['ls-files', '-z', '--', ...GUARDED], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean)
} catch (error) {
  fail(`cannot list tracked files in ${root}: ${error instanceof Error ? error.message : String(error)}`)
}

for (const dir of GUARDED) {
  if (!tracked.some((file) => file.startsWith(`${dir}/`))) fail(`no tracked files under ${dir}/`)
}

const allowed = new Set(ALLOWED_OWNERS.map((owner) => owner.toLowerCase()))
const refused: string[] = []
let links = 0

for (const file of tracked) {
  let text: string
  try {
    text = readFileSync(join(root, file), 'utf8')
  } catch (error) {
    fail(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  for (const [index, line] of text.split('\n').entries()) {
    for (const [, owner = ''] of line.matchAll(LINK)) {
      links++
      if (!allowed.has(owner.toLowerCase())) {
        refused.push(`${file}:${index + 1}: owner not on the allowlist: ${owner}`)
      }
    }
  }
}

if (refused.length > 0) {
  console.error(refused.join('\n'))
  console.error(
    `check-github-owners: ${refused.length} link(s) with an owner not on the allowlist. ` +
      'Correct the link, or add the owner to ALLOWED_OWNERS in .github/scripts/check-github-owners.ts.',
  )
  process.exit(1)
}

console.log(`check-github-owners: checked ${links} link(s) under ${GUARDED.join('/, ')}/: every owner is on the allowlist.`)

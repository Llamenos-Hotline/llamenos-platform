import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'

/**
 * Drift and accident detection for the orchestrator's use of the GitHub API
 * endpoints that can make a PR look reviewed or checked. They catch an
 * UNINTENDED endpoint mention in review. They are NOT a security boundary: a
 * static scan of source text cannot enforce what a runtime reaches. The rails
 * live here, not inline in a test, so each can be pointed at synthetic
 * violations as well as at the real tree. Each returns one message per
 * violation; empty means admitted.
 *
 *  - `checkRunsViolations` confines every mention of `check-runs` to one read
 *    whose path is pinned to a validated commit SHA. Nothing in the fleet
 *    writes a check run.
 *  - `statusesViolations` bans `/statuses/` outright, at the same scanning
 *    depth (raw text AND cooked literal text): a commit status accepts a PAT
 *    and satisfies a required context (#1483, #1867).
 *  - `approveEventViolations` refuses any APPROVE review event and any review
 *    POST: the fleet posts no PR review at all (#4145).
 */

export const SRC = join(process.cwd(), 'orchestrator', 'src')
export const GH_FILE = join(SRC, 'gh.ts')
export const MISSING_CHECKS_FILE = join(SRC, 'missing-checks.ts')

export function orchestratorSources(): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = []
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.name.endsWith('.ts')) out.push({ file: full, text: readFileSync(full, 'utf8') })
    }
  }
  walk(SRC)
  return out
}

const rel = (file: string): string => relative(process.cwd(), file)

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
}

function sameFile(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true
  return existsSync(a) && existsSync(b) && realpathSync(a) === realpathSync(b)
}

// ---------------------------------------------------------------------------
// The check-runs text rail, pinned
// ---------------------------------------------------------------------------

/**
 * A program over one source (the real file, or a synthetic one placed at the
 * same path) and whatever it imports from disk, so an identifier can be
 * resolved to the declaration it actually names. A local
 * `const commitSha = (x) => x` shadows the import and resolves to itself.
 */
function checkerFor(file: string, text: string): { sf: ts.SourceFile; checker: ts.TypeChecker } {
  const options: ts.CompilerOptions = {
    noLib: true, noEmit: true, types: [], allowImportingTsExtensions: true,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.Latest,
  }
  const host = ts.createCompilerHost(options, true)
  const { getSourceFile, fileExists, readFile } = host
  const own = (name: string): boolean => resolve(name) === resolve(file)
  host.getSourceFile = (name, lang, ...rest) => own(name) ? ts.createSourceFile(name, text, lang, true) : getSourceFile.call(host, name, lang, ...rest)
  host.fileExists = (name) => own(name) || fileExists.call(host, name)
  host.readFile = (name) => own(name) ? text : readFile.call(host, name)
  const program = ts.createProgram([file], options, host)
  const sf = program.getSourceFile(file)
  if (!sf) throw new Error(`no source file for ${file}`)
  return { sf, checker: program.getTypeChecker() }
}

/** Whether `e` is a bare identifier naming `gh.ts`'s export `name`. */
function namesGhExport(checker: ts.TypeChecker, e: ts.Expression, name: string): boolean {
  if (!ts.isIdentifier(e)) return false
  let sym = checker.getSymbolAtLocation(e)
  if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym)
  const decl = sym?.declarations?.[0]
  return sym?.name === name && decl !== undefined && sameFile(decl.getSourceFile().fileName, GH_FILE)
}

/** The tail `/check-runs`, optionally followed by a plain query. */
const PINNED_TAIL = /^\/check-runs(?:\?[A-Za-z0-9_=&]*)?$/

/**
 * The ONE shape of check-runs read admitted anywhere,
 * matched on the AST and on cooked (post-escape) text:
 *
 *     `repos/${REPO}/commits/${commitSha(<expr>)}/check-runs?<query>`
 *
 * untagged, with `REPO` and `commitSha` resolving to `gh.ts`'s own exports.
 * Every segment is then fixed or a validated 40-hex SHA, so the path cannot
 * resolve anywhere but `repos/{R}/commits/<sha>/check-runs` — a GET-only
 * resource; GitHub offers no create or update there.
 */
function isPinnedRead(t: ts.TemplateExpression, checker: ts.TypeChecker): boolean {
  if (ts.isTaggedTemplateExpression(t.parent)) return false
  const [repo, sha, ...rest] = t.templateSpans
  if (!repo || !sha || rest.length > 0) return false
  const call = sha.expression
  return t.head.text === 'repos/' &&
    namesGhExport(checker, repo.expression, 'REPO') && repo.literal.text === '/commits/' &&
    ts.isCallExpression(call) && !call.questionDotToken && call.arguments.length === 1 &&
    namesGhExport(checker, call.expression, 'commitSha') &&
    ts.isTemplateTail(sha.literal) && PINNED_TAIL.test(sha.literal.text)
}

const isLiteralToken = (n: ts.Node): n is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateLiteralLikeNode =>
  ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)

/**
 * A file may name `check-runs` —
 * in its source text, or in the cooked text of any literal (`check\-runs`,
 * `check\u002druns`) — only if it is one of `readers`, and then ONLY as the
 * tail of a pinned read. Applied to every occurrence, so a pinned read cannot
 * alibi a comment, a second literal, or a bare endpoint in the same file.
 *
 * `readers` is `missing-checks.ts` alone, not "any file with a pinned read":
 * every other file that names the endpoint is refused, and this rail gives up
 * exactly the one admission #1673 needs.
 */
export function checkRunsViolations(
  sources: { file: string; text: string }[],
  readers: readonly string[] = [MISSING_CHECKS_FILE],
): string[] {
  const out: string[] = []
  for (const { file, text } of sources) {
    const raw = [...text.matchAll(/check-runs/g)].map((m) => m.index)
    const quick = parse(file, text)
    let cooked = false
    const scan = (n: ts.Node): void => {
      if (isLiteralToken(n) && n.text.includes('check-runs')) cooked = true
      if (!cooked) ts.forEachChild(n, scan)
    }
    scan(quick)
    if (raw.length === 0 && !cooked) continue

    if (!readers.some((r) => sameFile(r, file))) {
      out.push(`${rel(file)}: names check-runs — only ${readers.map(rel).join(', ')} may read it, and nothing writes it`)
      continue
    }
    const { sf, checker } = checkerFor(file, text)
    const pinned = new Set<ts.Node>()
    const naming: ts.Node[] = []
    const visit = (n: ts.Node): void => {
      const tail = ts.isTemplateExpression(n) && isPinnedRead(n, checker) ? n.templateSpans[1]?.literal : undefined
      if (tail) pinned.add(tail)
      if (isLiteralToken(n) && n.text.includes('check-runs')) naming.push(n)
      ts.forEachChild(n, visit)
    }
    visit(sf)
    const where = (pos: number): string => `${rel(file)}:${sf.getLineAndCharacterOfPosition(pos).line + 1}`
    for (const pos of raw) {
      const inPinned = [...pinned].some((l) => pos >= l.getStart(sf) && pos < l.getEnd())
      if (!inPinned) out.push(`${where(pos)}: check-runs outside a pinned repos/\${REPO}/commits/\${commitSha(…)}/check-runs read`)
    }
    for (const l of naming) {
      if (!pinned.has(l)) out.push(`${where(l.getStart(sf))}: a literal spells check-runs outside a pinned read`)
    }
  }
  return [...new Set(out)]
}

/**
 * The `/statuses/` ban, at the same scanning depth as `checkRunsViolations`
 * (#1867): the endpoint is refused in the raw text AND in the cooked text of
 * any literal (`/statuses\u002f`), in every orchestrator source file, with no
 * admitted file at all. `POST /statuses/<sha>` accepts a PAT and satisfies a
 * required context, which is why the write path must not exist here (#1483)
 * — and a rail that reads only raw text would miss the one spelling that
 * still reaches the API. This keeps the weaker signal's rail no shallower
 * than the check-runs rail it is the rejected shortcut for.
 */
export function statusesViolations(sources: { file: string; text: string }[]): string[] {
  const out: string[] = []
  for (const { file, text } of sources) {
    if (/\/statuses\//.test(text)) {
      out.push(`${rel(file)}: names /statuses/ — a commit status accepts a PAT and satisfies a required context (#1483)`)
      continue
    }
    const sf = parse(file, text)
    let cooked = false
    const scan = (n: ts.Node): void => {
      if (isLiteralToken(n) && n.text.includes('/statuses/')) cooked = true
      if (!cooked) ts.forEachChild(n, scan)
    }
    scan(sf)
    if (cooked) out.push(`${rel(file)}: a literal cooks to /statuses/ — a commit status accepts a PAT and satisfies a required context (#1483)`)
  }
  return out
}
// ---------------------------------------------------------------------------
// The fleet approves nothing and posts no PR review (#4145).
// ---------------------------------------------------------------------------

/**
 * Merging needs a code owner's approval on the last push (CODEOWNERS plus the
 * ruleset), and a code owner gives it by hand. The fleet's own CI review that
 * once posted a review from one workflow job was removed (#4145), so no file
 * under orchestrator/, scripts/ or .github/ may name an APPROVE review event
 * (a quoted `'APPROVE'` literal, `event: 'APPROVE'`, `event=APPROVE`), take an
 * approval shortcut (the `--approve` flag, `gh pr review ... -a`, an
 * `.approve(` call, `createReview`), or POST a review.
 *
 * Drift detection over source text, like every rail in this file: it catches
 * an accidental or careless new approval site in review. It is not a boundary.
 */

/** The APPROVE forms refused everywhere. */
const APPROVE_LITERALS: RegExp[] = [
  /\bevent\s*[:=]\s*['"`]?APPROVE\b/g,
  /['"`]APPROVE['"`]/g,
]
/** The shortcuts refused everywhere. */
const APPROVE_SHORTCUTS: RegExp[] = [
  /--approve\b/g,
  /\bpr\s+review\b[^\n]*\s-a(?:\s|$)/g,
  /\.approve\s*\(/g,
  /\bcreateReview\b/g,
]
/** A request that POSTs a review. `gh api` POSTs by default as soon as it carries
 *  a field (`-f`/`-F`/`--field`/`--raw-field`/`--input`), so an explicit `-X POST` is
 *  not required: any `gh api` call whose path ends in `/reviews` and that has an
 *  `event` field or any body is a review POST. A bare read (`gh api .../reviews`,
 *  `?per_page=100`) or an explicit GET has neither and is not matched. */
const REVIEW_POST_EXPLICIT = /(?:-X|--method)\s+POST\b[^\n]*\/reviews\b/g
const REVIEW_API_CALL = /\bgh\s+api\b[^\n]*\/reviews(?![\w/])[^\n]*/g
const REVIEW_BODY_FLAG = /(?:^|\s)(?:-f|-F|--field|--raw-field|--input)(?:\s|=|\S)|\bevent\s*=/
const EXPLICIT_GET = /(?:-X|--method)\s+GET\b/
function reviewPosts(code: string): string[] {
  const out = [...code.matchAll(REVIEW_POST_EXPLICIT)].map((m) => m[0])
  for (const m of code.matchAll(REVIEW_API_CALL)) {
    if (EXPLICIT_GET.test(m[0])) continue
    // `/reviews` followed by `?query` is a read unless a body flag says otherwise.
    if (REVIEW_BODY_FLAG.test(m[0])) out.push(m[0])
  }
  return out
}
/** A line that is only a comment cannot post anything. */
const COMMENT_LINE = /^\s*(?:#|\/\/|\*|\/\*)/

export interface ApprovalSource { file: string; text: string }

/** Every approving-review site and every review POST. One message per
 *  violation; empty means admitted. */
export function approveEventViolations(sources: readonly ApprovalSource[]): string[] {
  const out: string[] = []
  for (const { file, text } of sources) {
    const code = text.split('\n').map((l) => COMMENT_LINE.test(l) ? '' : l).join('\n')
    for (const form of APPROVE_LITERALS) {
      for (const m of code.matchAll(form)) out.push(`${rel(file)}: names an APPROVE review (${m[0].trim()}) — the fleet approves nothing`)
    }
    for (const form of APPROVE_SHORTCUTS) {
      for (const m of code.matchAll(form)) out.push(`${rel(file)}: approves by a shortcut (${m[0].trim()}) — the fleet approves nothing`)
    }
    for (const m of new Set(reviewPosts(code))) {
      out.push(`${rel(file)}: POSTs a review (${m.trim()}) — the fleet posts no PR review`)
    }
  }
  return out
}

const APPROVAL_SCAN_DIRS = ['orchestrator', 'scripts', '.github']
const APPROVAL_SCAN_EXT = /\.(?:ts|tsx|js|mjs|cjs|sh|bash|yml|yaml|py|json)$/

/** Every code/config file under orchestrator/, scripts/ and .github/. */
export function approvalSources(): ApprovalSource[] {
  const out: ApprovalSource[] = []
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue
      const full = join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (APPROVAL_SCAN_EXT.test(e.name)) out.push({ file: full, text: readFileSync(full, 'utf8') })
    }
  }
  for (const d of APPROVAL_SCAN_DIRS) walk(join(process.cwd(), d))
  return out
}

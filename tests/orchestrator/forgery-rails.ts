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
 *  - `approveEventViolations` admits exactly one review-submission site,
 *    `review-submit.ts`, and refuses every other review event, APPROVE,
 *    shortcut and review POST (#4171).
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
// One review-submission site, and no other (#4171, narrowing #4145).
// ---------------------------------------------------------------------------

/**
 * Merging needs a code owner's approval on the last push (CODEOWNERS plus the
 * ruleset). The advisory review loop submits ONE review per pass as the
 * code-owner reviewer identity, from ONE file: `orchestrator/src/review-submit.ts`.
 * It is the only file under orchestrator/, scripts/ or .github/ that may name
 * a review event, an APPROVE literal, a review endpoint or a review POST, and
 * inside it the rail pins the shape of the site:
 *
 *  - exactly one `'APPROVE'` literal, in `reviewEventFor`, the one verdict-to-
 *    event table;
 *  - exactly one review endpoint, so exactly one POST;
 *  - every `event` that reaches a payload is a variable whose declaration is a
 *    call to `reviewEventFor` — never a parameter, a property of the PR or the
 *    engine's output, or a literal.
 *
 * Everywhere else a review site is refused: an APPROVE or any review-event
 * literal, the `--approve` / `--request-changes` flags, `gh pr review`, an
 * `.approve(` call, `createReview`, and a review POST or endpoint — in
 * `.github/` and `scripts/` too. Reading reviews (`?per_page=…`) is fine.
 *
 * Drift detection over source text, like every rail in this file: it catches
 * an accidental or careless new review site in review. It is not a boundary.
 */
export const REVIEW_SUBMIT_FILE = join(SRC, 'review-submit.ts')

/** A review event named as a value, anywhere but the one site. */
const REVIEW_EVENT_LITERALS: RegExp[] = [
  /\bevent\s*[:=]\s*['"`]?(?:APPROVE|COMMENT|REQUEST_CHANGES)\b/g,
  /['"`]APPROVE['"`]/g,
  /['"`]REQUEST_CHANGES['"`]/g,
]
/** The shortcuts refused everywhere, the one site included. */
const APPROVE_SHORTCUTS: RegExp[] = [
  /--approve\b/g,
  /--request-changes\b/g,
  /\bpr\s+review\b[^\n]*\s-a(?:\s|$)/g,
  /\bgh\s+pr\s+review\b/g,
  /\[\s*['"]pr['"]\s*,\s*['"]review['"]/g,
  /\.approve\s*\(/g,
  /\bcreateReview\b/g,
]
/** A request that POSTs a review, in shell or workflow text. */
const REVIEW_POST = /(?:-X|--method)\s+POST\b[^\n]*\/reviews\b/g
/** A pulls/<n>/reviews path that is not a read (no query, no sub-resource). */
const REVIEW_ENDPOINT = /\/pulls\/[^\s'"`]*\/reviews\b(?![?/\w])/g
/** A line that is only a comment cannot post anything. */
const COMMENT_LINE = /^\s*(?:#|\/\/|\*|\/\*)/

export interface ApprovalSource { file: string; text: string }

const stripComments = (text: string): string => text.split('\n').map((l) => COMMENT_LINE.test(l) ? '' : l).join('\n')

/** The name of the function-like declaration enclosing a node ('' when none). */
function enclosingFunction(n: ts.Node): string {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name) return p.name.getText()
  }
  return ''
}

/**
 * The structure of the one submission site. `text` is the file's source; the
 * result is one message per violation, empty meaning the site is the admitted
 * shape. Read from the AST, so a literal in a comment or a doc string counts
 * for nothing and a reformatted one still counts.
 */
export function submissionSiteViolations(file: string, text: string): string[] {
  const out: string[] = []
  const sf = parse(file, text)
  const approve: ts.Node[] = []
  const endpoints: ts.Node[] = []
  const eventProps: { node: ts.Node; ok: boolean }[] = []
  const eventDecls: { node: ts.Node; ok: boolean }[] = []
  const callsFn = (e: ts.Expression | undefined, name: string): boolean =>
    e !== undefined && ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === name
  const visit = (n: ts.Node): void => {
    if (isLiteralToken(n)) {
      if (n.text === 'APPROVE') approve.push(n)
      if (n.text.includes('/reviews')) endpoints.push(n)
    }
    if (ts.isShorthandPropertyAssignment(n) && n.name.text === 'event') eventProps.push({ node: n, ok: true })
    if (ts.isPropertyAssignment(n) && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) && n.name.text === 'event') {
      eventProps.push({ node: n, ok: ts.isIdentifier(n.initializer) && n.initializer.text === 'event' })
    }
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'event') {
      eventDecls.push({ node: n, ok: callsFn(n.initializer, 'reviewEventFor') })
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(n.left) && n.left.name.text === 'event') {
      eventProps.push({ node: n, ok: false })
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  const where = (n: ts.Node): string => `${rel(file)}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`

  if (approve.length !== 1) out.push(`${rel(file)}: names ${approve.length} APPROVE literals — exactly one, in reviewEventFor, is admitted`)
  for (const n of approve) {
    if (enclosingFunction(n) !== 'reviewEventFor') out.push(`${where(n)}: an APPROVE literal outside reviewEventFor`)
  }
  if (endpoints.length !== 1) out.push(`${rel(file)}: names ${endpoints.length} review endpoints — exactly one submission site is admitted`)
  for (const { node, ok } of eventProps) {
    if (!ok) out.push(`${where(node)}: an event that does not come from the \`event\` variable — it must be decided by reviewEventFor alone`)
  }
  if (eventDecls.length === 0) out.push(`${rel(file)}: no \`const event = reviewEventFor(…)\` — the event must be decided by reviewEventFor`)
  for (const { node, ok } of eventDecls) {
    if (!ok) out.push(`${where(node)}: \`event\` is not the result of reviewEventFor — a review event must never come from PR or engine input`)
  }
  return out
}

/** Every review site outside the one submission site, and the shape of that site. */
export function approveEventViolations(
  sources: readonly ApprovalSource[],
  site: string = REVIEW_SUBMIT_FILE,
): string[] {
  const out: string[] = []
  for (const { file, text } of sources) {
    const code = stripComments(text)
    const isSite = sameFile(file, site)
    for (const form of APPROVE_SHORTCUTS) {
      for (const m of code.matchAll(form)) out.push(`${rel(file)}: submits a review by a shortcut (${m[0].trim()}) — only review-submit.ts submits one`)
    }
    if (isSite) {
      out.push(...submissionSiteViolations(file, text))
      continue
    }
    for (const form of REVIEW_EVENT_LITERALS) {
      for (const m of code.matchAll(form)) out.push(`${rel(file)}: names a review event (${m[0].trim()}) — only review-submit.ts submits a review`)
    }
    for (const m of code.matchAll(REVIEW_POST)) {
      out.push(`${rel(file)}: POSTs a review (${m[0].trim()}) — only review-submit.ts submits a review`)
    }
    for (const m of code.matchAll(REVIEW_ENDPOINT)) {
      out.push(`${rel(file)}: names the review-submission endpoint (${m[0].trim()}) — only review-submit.ts submits a review`)
    }
  }
  return out
}

/** The bypass flags, refused in every orchestrator source. */
export const BYPASS_FLAGS = ['--admin', '--bypass'] as const
export function bypassViolations(sources: readonly ApprovalSource[]): string[] {
  const out: string[] = []
  for (const { file, text } of sources) {
    for (const flag of BYPASS_FLAGS) if (text.includes(flag)) out.push(`${rel(file)}: contains ${flag}`)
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

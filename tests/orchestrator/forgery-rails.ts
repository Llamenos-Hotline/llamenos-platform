import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { trackedFiles } from './codeowners.js'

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
 * ruleset). The advisory review loop submits ONE review per pass from ONE file,
 * `orchestrator/src/review-submit.ts`: through the operator's approver command
 * when one is configured, otherwise as the fleet's own account, comment-only. It
 * is the only file under orchestrator/, scripts/ or .github/ that may name a
 * review event, an APPROVE literal, a review endpoint or a review POST, and
 * inside it the rail pins the shape of the site:
 *
 *  - exactly one `'APPROVE'` literal, in `reviewEventFor`, the one verdict-to-
 *    event table, which returns nothing but the three event literals;
 *  - `reviewRequest` decides the event as a `const` initialised by calling
 *    `reviewEventFor`, and returns exactly two object literals with exactly
 *    `via`, `command`, `args` and `stdin` (no spread, no computed key);
 *  - exactly one review endpoint, in one `gh api --method POST … --input -`
 *    argv, whose stdin is `JSON.stringify` of one object literal with exactly
 *    `commit_id`, `event`, `body` and `comments`;
 *  - exactly one `--event` flag, in the approver's argv, followed by that const;
 *  - the name `event` appears nowhere else in the file: not as a parameter, a
 *    destructured binding, a property read or write, or a string;
 *  - a request reaches a process one way: one `.run(...)` call whose argument is
 *    the direct result of `reviewRequest`, and one `spawn` of that request's own
 *    `command` and `args`, its stdin ended with that request's own `stdin`. The
 *    file starts no process any other way.
 *
 * So there is no path from the PR or the engine's output to the posted event.
 *
 * Everywhere else a review site is refused: an APPROVE or any review-event
 * literal, the `--approve` / `--request-changes` flags, `gh pr review`, an
 * `.approve(` call, `createReview`, a GraphQL review mutation, and a review POST
 * or endpoint — in `.github/` and `scripts/` too, on one line, wrapped with a
 * backslash, or as an argv array. A demonstrable read is fine: a `gh api` call
 * with no field, body or method, or an endpoint with a query (`?per_page=…`).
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
  // GraphQL's review mutations carry the event in a variable, so the mutation
  // name is what there is to see.
  /\b(?:add|submit|update|dismiss|delete)PullRequestReview\w*/g,
]
/** A request that POSTs a review, in shell or workflow text. */
const REVIEW_POST = /(?:-X|--method)[\s=]*['"]?POST\b[^\n]*\/reviews\b/gi
/** A `gh api` call to a review endpoint, to the end of its (joined) line. `gh api`
 *  POSTs by default as soon as it carries a field or a body, so no `-X POST` is
 *  needed for one to be a post. */
const REVIEW_API_CALL = /\bgh\s+api\b[^\n]*\/reviews(?![\w-])[^\n]*/g
/** A flag that gives a `gh api` call a method, a field or a body. */
const REQUEST_FLAG = /(?:^|\s)['"]?(?:-X|--method|-f|-F|--field|--raw-field|--input)|\bevent\s*=/
const EXPLICIT_GET = /(?:-X|--method)[\s=]*['"]?GET\b/i
/** A pulls/<n>/reviews path with no query, or one that submits a pending review. */
const REVIEW_ENDPOINT = /\/pulls\/[^\s'"`]*\/reviews(?:\b(?![?/\w])|\/[^\s'"`/]+\/events\b)/g
const NAMES_REVIEWS = /\/pulls\/[^\s'"`]*\/reviews(?![\w-])/
/** A line that is only a comment cannot post anything. */
const COMMENT_LINE = /^\s*(?:#|\/\/|\*|\/\*)/

export interface ApprovalSource { file: string; text: string }

/** Backslash-continued lines as the one line the shell reads. */
const joinContinuations = (text: string): string => text.replace(/\\\r?\n[ \t]*/g, ' ')

/** One finding per review call in shell, workflow or script text. A call that
 *  only reads is removed from what the endpoint rule then sees. */
function shellReviewPosts(code: string): { posts: string[]; rest: string } {
  const posts = [...code.matchAll(REVIEW_POST)].map((m) => m[0])
  const rest = code.replace(REVIEW_API_CALL, (call) => {
    if (EXPLICIT_GET.test(call)) return ''
    if (!REQUEST_FLAG.test(call)) return ''
    posts.push(call)
    return call
  })
  return { posts, rest }
}

const SCRIPT_EXT = /\.(?:ts|tsx|js|mjs|cjs)$/

/** The cooked text of a string or template, each `${…}` as one placeholder. */
function literalText(n: ts.Node): string | undefined {
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text
  if (ts.isTemplateExpression(n)) return n.head.text + n.templateSpans.map((s) => `X${s.literal.text}`).join('')
  return undefined
}

/**
 * The review endpoints a script names that are not demonstrably reads. Read from
 * the AST, so an argv array counts as one call however many lines it takes.
 */
function scriptReviewPosts(file: string, text: string): string[] {
  // Without the word, or an escape that could spell it, there is nothing to parse for.
  if (!/reviews|\\[ux]/.test(text)) return []
  const out: string[] = []
  const visit = (n: ts.Node): void => {
    const lit = literalText(n)
    if (lit !== undefined && NAMES_REVIEWS.test(lit) && !readsReviews(n, lit)) out.push(n.getText())
    ts.forEachChild(n, visit)
  }
  visit(parse(file, text))
  return out
}

function readsReviews(n: ts.Node, lit: string): boolean {
  // A whole shell command inside one literal is the shell rule's to judge.
  if (/\bgh\s+api\b/.test(lit)) return true
  const hasQuery = /\/reviews\?/.test(lit)
  if (ts.isArrayLiteralExpression(n.parent)) {
    const argv = n.parent.elements
    const words = argv.map((e) => literalText(e))
    const flags = words.filter((w) => w !== undefined).join(' ')
    if (EXPLICIT_GET.test(flags)) return true
    // An element that is not a plain value could be any flag at all.
    if (argv.some((e) => ts.isSpreadElement(e))) return false
    return !REQUEST_FLAG.test(flags) && (hasQuery || words.includes('api'))
  }
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (ts.isCallExpression(p)) return hasQuery && !/['"`]POST['"`]|\bbody\s*:/.test(p.getText())
    if (ts.isStatement(p)) break
  }
  return hasQuery
}

const stripComments = (text: string): string => text.split('\n').map((l) => COMMENT_LINE.test(l) ? '' : l).join('\n')

/** The top-level function `name` of a source file. */
const functionNamed = (sf: ts.SourceFile, name: string): ts.FunctionDeclaration | undefined => {
  const found = sf.statements.filter((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name)
  return found.length === 1 ? found[0] : undefined
}

const nodesIn = (root: ts.Node): ts.Node[] => {
  const out: ts.Node[] = []
  const visit = (n: ts.Node): void => { out.push(n); ts.forEachChild(n, visit) }
  visit(root)
  return out
}

/** The flags that would put an event, a body or a method on the command line. */
const ARGV_REQUEST_FLAG = /^(?:-X|--method|-f|-F|--field|--raw-field|--input)/
const EVENTS: readonly string[] = ['APPROVE', 'REQUEST_CHANGES', 'COMMENT']
const REQUEST_KEYS = 'args,command,stdin,via'
const GITHUB_KEYS = 'body,comments,commit_id,event'
/** Ways to start a process other than the one `spawn`. */
const OTHER_PROCESS = /^(?:exec|execFile|execSync|execFileSync|spawnSync|fork|execa|\$)$/

/**
 * The structure of the one submission site, followed from the process that is
 * run back to `reviewEventFor`. `text` is the file's source; the result is one
 * message per violation, empty meaning the site is the admitted shape. Names are
 * resolved to their declarations, so a shadowed or destructured one is not
 * mistaken for the real thing. Read from the AST, so a comment counts for nothing
 * and a reformatted literal still counts.
 */
export function submissionSiteViolations(file: string, text: string): string[] {
  const out: string[] = []
  const { sf, checker } = checkerFor(file, text)
  const where = (n: ts.Node): string => `${rel(file)}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`
  const declOf = (id: ts.Identifier): ts.Declaration | undefined => {
    const sym = ts.isShorthandPropertyAssignment(id.parent)
      ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id)
    return sym?.declarations?.length === 1 ? sym.declarations[0] : undefined
  }
  const callsTo = (e: ts.Expression | undefined, fn: ts.FunctionDeclaration | undefined): boolean =>
    fn !== undefined && e !== undefined && ts.isCallExpression(e) && ts.isIdentifier(e.expression) && declOf(e.expression) === fn
  const keysOf = (o: ts.ObjectLiteralExpression): string => o.properties.map((p) =>
    (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && ts.isIdentifier(p.name) ? p.name.text : '(spread or computed)').sort().join()
  const prop = (o: ts.ObjectLiteralExpression, name: string): ts.ObjectLiteralElementLike | undefined =>
    o.properties.find((p) => p.name !== undefined && ts.isIdentifier(p.name) && p.name.text === name)

  const all = nodesIn(sf)
  const table = functionNamed(sf, 'reviewEventFor')
  const request = functionNamed(sf, 'reviewRequest')
  if (table === undefined) out.push(`${rel(file)}: no single reviewEventFor — the one place an event is decided`)
  if (request === undefined) out.push(`${rel(file)}: no single reviewRequest — the one place a submission is made`)
  const inRequest = new Set(request === undefined ? [] : nodesIn(request))

  // One APPROVE, in the table, and a table that can only answer with an event literal.
  const approve = all.filter((n) => isLiteralToken(n) && n.text === 'APPROVE')
  if (approve.length !== 1) out.push(`${rel(file)}: names ${approve.length} APPROVE literals — exactly one, in reviewEventFor, is admitted`)
  const inTable = new Set(table === undefined ? [] : nodesIn(table))
  for (const n of approve) if (!inTable.has(n)) out.push(`${where(n)}: an APPROVE literal outside reviewEventFor`)
  const isEvent = (e: ts.Expression | undefined): boolean => e !== undefined && (
    ts.isConditionalExpression(e) ? isEvent(e.whenTrue) && isEvent(e.whenFalse) : ts.isStringLiteral(e) && EVENTS.includes(e.text))
  for (const n of inTable) {
    if (ts.isReturnStatement(n) && !isEvent(n.expression)) out.push(`${where(n)}: reviewEventFor returns something other than an event literal`)
  }

  // The decided event: one const in reviewRequest, initialised by calling the table.
  const decided = [...inRequest].filter((n): n is ts.VariableDeclaration =>
    ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'event')
  const event = decided.length === 1 && decided[0] !== undefined && (ts.getCombinedNodeFlags(decided[0]) & ts.NodeFlags.Const) !== 0 &&
    callsTo(decided[0].initializer, table) ? decided[0] : undefined
  if (request !== undefined && event === undefined) {
    out.push(`${where(request)}: the event is not one const in reviewRequest holding the result of reviewEventFor`)
  }
  const isDecided = (e: ts.Node | undefined): boolean => event !== undefined && e !== undefined && ts.isIdentifier(e) && declOf(e) === event
  const admitted = new Set<ts.Node>()
  if (event !== undefined) admitted.add(event.name)

  // What reviewRequest returns: two requests, the GitHub one's body carrying the event.
  const returns = [...inRequest].filter(ts.isReturnStatement)
  const objects = returns.map((r) => r.expression).filter((e): e is ts.ObjectLiteralExpression => e !== undefined && ts.isObjectLiteralExpression(e))
  if (request !== undefined && (returns.length !== 2 || objects.length !== 2 || objects.some((o) => keysOf(o) !== REQUEST_KEYS))) {
    out.push(`${where(request)}: reviewRequest must return exactly two object literals with exactly ${REQUEST_KEYS}`)
  }
  for (const o of objects) {
    const stdin = prop(o, 'stdin')
    const value = stdin !== undefined && ts.isPropertyAssignment(stdin) ? stdin.initializer : undefined
    if (value === undefined || !ts.isCallExpression(value) || value.expression.getText(sf) !== 'JSON.stringify') continue
    const body = value.arguments[0]
    if (value.arguments.length !== 1 || body === undefined || !ts.isObjectLiteralExpression(body) || keysOf(body) !== GITHUB_KEYS) {
      out.push(`${where(value)}: GitHub's request body must be JSON.stringify of one object literal with exactly ${GITHUB_KEYS}`)
      continue
    }
    const p = prop(body, 'event')
    const v = p === undefined ? undefined : ts.isShorthandPropertyAssignment(p) ? p.name : ts.isPropertyAssignment(p) ? p.initializer : undefined
    if (p !== undefined && p.name !== undefined && isDecided(v)) admitted.add(p.name).add(v as ts.Node)
    else out.push(`${where(body)}: the posted event is not the const reviewEventFor decided`)
  }

  // The approver's argv: one --event, followed by the decided const.
  const eventFlags = all.filter((n) => isLiteralToken(n) && n.text === '--event')
  if (eventFlags.length !== 1) out.push(`${rel(file)}: names ${eventFlags.length} --event flags — exactly one, in the approver's argv, is admitted`)
  for (const flag of eventFlags) {
    const argv = ts.isArrayLiteralExpression(flag.parent) && inRequest.has(flag.parent) ? flag.parent.elements : undefined
    const next = argv?.[argv.indexOf(flag as ts.Expression) + 1]
    if (argv !== undefined && isDecided(next)) admitted.add(next as ts.Node)
    else out.push(`${where(flag)}: --event is not followed by the const reviewEventFor decided, in reviewRequest's argv`)
  }

  for (const n of all) {
    const named = (ts.isIdentifier(n) && n.text === 'event') || (isLiteralToken(n) && /^event$|\bevent["']?\s*[=:]/.test(n.text))
    if (named && !admitted.has(n)) out.push(`${where(n)}: names \`event\` outside reviewRequest — a review event must never come from PR or engine input`)
    if (ts.isIdentifier(n) && n.text === 'JSON' && declOf(n) !== undefined && declOf(n)?.getSourceFile() === sf) {
      out.push(`${where(n)}: JSON is redeclared, so what reviewRequest serialises is not what it reads`)
    }
  }

  // The endpoint: one, in one `gh api --method POST <endpoint> --input -` argv in reviewRequest.
  const endpoints = all.filter((n) => isLiteralToken(n) && n.text.includes('/reviews'))
  if (endpoints.length !== 1) out.push(`${rel(file)}: names ${endpoints.length} review endpoints — exactly one submission site is admitted`)
  const argvs = all.filter(ts.isArrayLiteralExpression).filter((a) => a.elements.some((e) => literalText(e)?.includes('/reviews') === true))
  const argv = argvs.length === 1 && argvs[0] !== undefined && inRequest.has(argvs[0]) ? argvs[0].elements : undefined
  const shape = argv?.map((e, i) => i === 3 ? '·' : literalText(e) ?? '?').join(' ')
  if (shape !== 'api --method POST · --input -') {
    out.push(`${rel(file)}: the review POST is not \`gh api --method POST <endpoint> --input -\` in reviewRequest`)
  }
  for (const n of all) {
    if (isLiteralToken(n) && ARGV_REQUEST_FLAG.test(n.text) && !(argv?.some((e) => e === n) ?? false)) {
      out.push(`${where(n)}: ${n.text} outside the one review POST`)
    }
  }

  // Delivery: one run of reviewRequest's direct result, and one spawn of exactly what it asks.
  const runs = all.filter((n): n is ts.CallExpression =>
    ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'run')
  const run = runs.length === 1 ? runs[0] : undefined
  if (run === undefined || run.arguments.length !== 1 || !callsTo(run.arguments[0], request)) {
    out.push(`${rel(file)}: a request must reach a process through exactly one .run(reviewRequest(...)) call`)
  }
  const spawns = all.filter((n): n is ts.CallExpression => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'spawn')
  const spawned = spawns.length === 1 ? spawns[0] : undefined
  let runner: ts.ParameterDeclaration | undefined
  for (let p: ts.Node | undefined = spawned; p !== undefined; p = p.parent) {
    if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && ts.isPropertyAssignment(p.parent) &&
      ts.isIdentifier(p.parent.name) && p.parent.name.text === 'run' && p.parameters.length === 1) {
      runner = p.parameters[0]
      break
    }
  }
  const field = (e: ts.Node | undefined, name: string): boolean => {
    const x = e !== undefined && ts.isArrayLiteralExpression(e) && e.elements.length === 1 && e.elements[0] !== undefined &&
      ts.isSpreadElement(e.elements[0]) ? e.elements[0].expression : e
    return runner !== undefined && x !== undefined && ts.isPropertyAccessExpression(x) && x.name.text === name &&
      ts.isIdentifier(x.expression) && declOf(x.expression) === runner
  }
  if (spawned === undefined || !field(spawned.arguments[0], 'command') || !field(spawned.arguments[1], 'args')) {
    out.push(`${rel(file)}: the one process started must be spawn(<request>.command, <request>.args) inside the io's run`)
  }
  const ends = all.filter((n): n is ts.CallExpression => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
    (n.expression.name.text === 'end' || n.expression.name.text === 'write'))
  if (ends.length !== 1 || ends[0] === undefined || !field(ends[0].arguments[0], 'stdin')) {
    out.push(`${rel(file)}: the spawned process's stdin must be written once, with <request>.stdin`)
  }
  for (const n of all) {
    if (ts.isIdentifier(n) && OTHER_PROCESS.test(n.text) && !ts.isPropertyAccessExpression(n.parent)) {
      out.push(`${where(n)}: starts a process another way (${n.text}) — the one site spawns one request`)
    }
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
    const code = joinContinuations(stripComments(text))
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
    const { posts, rest } = shellReviewPosts(code)
    if (SCRIPT_EXT.test(file)) posts.push(...scriptReviewPosts(file, text))
    for (const m of new Set(posts)) out.push(`${rel(file)}: POSTs a review (${m.trim()}) — only review-submit.ts submits a review`)
    // A script's endpoints were judged call by call from its AST, above.
    if (SCRIPT_EXT.test(file)) continue
    for (const m of rest.matchAll(REVIEW_ENDPOINT)) {
      out.push(`${rel(file)}: names the review-submission endpoint (${m[0].trim()}) — only review-submit.ts submits a review`)
    }
  }
  return out
}

/** The bypass flags, refused in every tracked code or config file. */
export const BYPASS_FLAGS = ['--admin', '--bypass'] as const
export function bypassViolations(sources: readonly ApprovalSource[]): string[] {
  const out: string[] = []
  for (const { file, text } of sources) {
    // The orchestrator's own source may not even mention one; elsewhere a comment
    // saying a flag is not used is not a use.
    const code = rel(file).startsWith('orchestrator/src/') ? text : stripComments(text)
    for (const flag of BYPASS_FLAGS) if (code.includes(flag)) out.push(`${rel(file)}: contains ${flag}`)
  }
  return out
}

const APPROVAL_SCAN_DIRS = ['orchestrator', 'scripts', '.github']
/** Code and config by extension, plus files with none: `orchestrator/bin/` holds shell scripts. */
const APPROVAL_SCAN_EXT = /(?:\.(?:ts|tsx|js|mjs|cjs|sh|bash|yml|yaml|py|json|service)|(?:^|\/)[^./]+)$/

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

/** Every tracked code/config file in the repository, for the bypass rail. The
 *  orchestrator's own tests are left out: they spell the flags to refuse them. */
export function trackedCodeSources(): ApprovalSource[] {
  return trackedFiles()
    .filter((f) => APPROVAL_SCAN_EXT.test(f) && !f.startsWith('tests/orchestrator/') && existsSync(f))
    .map((f) => ({ file: join(process.cwd(), f), text: readFileSync(f, 'utf8') }))
}

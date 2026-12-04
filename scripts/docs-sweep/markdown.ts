/**
 * markdown.ts — pure extraction of checkable references from one Markdown doc.
 *
 * No I/O: every function takes text and returns data, so the rules are tested
 * on synthetic strings. `inventory.ts` decides what exists; this file only says
 * what a doc claims exists.
 *
 * The extractors are deliberately conservative. A reference is emitted only in
 * a shape that is unambiguous enough to check mechanically (an inline code span,
 * a fenced block, a link target); prose is never mined for names. A miss costs a
 * researcher nothing, a false alarm costs every researcher a tool call.
 */

export type RefKind = 'path' | 'command' | 'env' | 'config' | 'route'

export interface DocRef {
  kind: RefKind
  /** The normalized reference: a repo path, a script name, a variable, a route. */
  ref: string
  /** 1-based line. */
  line: number
}

export interface DocLink {
  /** The raw link target, as written. */
  target: string
  line: number
}

export interface Heading {
  level: number
  text: string
  line: number
}

/** `mask[i]` is true for a fence line or a line inside a fenced block. */
export function fenceMask(lines: readonly string[]): boolean[] {
  const mask: boolean[] = []
  let open: string | null = null
  for (const l of lines) {
    const m = /^\s*(```+|~~~+)/.exec(l)
    if (open === null && m) {
      open = m[1][0]
      mask.push(true)
    } else if (open !== null && m && m[1][0] === open) {
      open = null
      mask.push(true)
    } else {
      mask.push(open !== null)
    }
  }
  return mask
}

/** The language tag of each fenced block, by the 0-based line it covers (undefined outside fences). */
function fenceLangs(lines: readonly string[]): (string | undefined)[] {
  const out: (string | undefined)[] = []
  let lang: string | undefined
  let open = false
  for (const l of lines) {
    const m = /^\s*(?:```+|~~~+)\s*([A-Za-z0-9_+-]*)/.exec(l)
    if (m && !open) {
      open = true
      lang = m[1].toLowerCase()
      out.push(undefined)
    } else if (m && open) {
      open = false
      out.push(undefined)
    } else {
      out.push(open ? lang : undefined)
    }
  }
  return out
}

/** Strip a YAML front-matter block, keeping line numbers (it becomes blank lines). */
function blankFrontMatter(lines: string[]): string[] {
  if (lines[0]?.trim() !== '---') return lines
  const end = lines.indexOf('---', 1)
  if (end < 0) return lines
  return lines.map((l, i) => (i <= end ? '' : l))
}

const INLINE_CODE = /`([^`\n]+)`/g
/** A path-shaped token: two or more segments, no spaces. */
const PATH_TOKEN = /^\.{0,2}\/?[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@*{},[\]-]*)+$/
const PLACEHOLDER = /[<>$…]|\.\.\.|\bX{3,}\b|YYYY|\bfoo\b/
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/
const SNAKE_KEY = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/
const BUN_RUN = /\b(?:bun|npm|pnpm|yarn)\s+run\s+(?:--[a-z-]+(?:[= ]\S+)?\s+)*([A-Za-z0-9:_./-]+)/g
const ROUTE = /(?:^|[\s`'"(=])(\/api(?:\/[A-Za-z0-9_\-:{}.<>*]+)+\/?)/g
/** Env assignment or expansion inside a fenced block: `$X`, `${X}`, `X=…`, `export X`. */
const ENV_IN_CODE = /(?:\$\{?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b|(?:^|\s|export\s+|-e\s+)([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)=)/g
/** A shell variable the doc's own snippet computes (`X=$(…)`, `read X`, `for X in`): not configuration. */
const LOCAL_VAR = /(?:\b([A-Z][A-Z0-9_]*)=(?:\$\(|`|"\$\()|\bread\s+(?:-\w+\s+)*([A-Z][A-Z0-9_]*)|\bfor\s+([A-Z][A-Z0-9_]*)\s+in\b)/g
const YAML_KEY = /^\s*-?\s*([a-z][a-z0-9]*(?:_[a-z0-9]+)+):(?:\s|$)/

/** Trailing `:12`, `:12-40`, `#L12`, and sentence punctuation that is not part of a path. */
export function cleanPathToken(raw: string): string {
  return raw
    .replace(/[),.;:'"]+$/, '')
    .replace(/#L\d+(?:-L?\d+)?$/, '')
    .replace(/:\d+(?:[-:]\d+)?$/, '')
    .replace(/^\.\//, '')
}

/**
 * Whether a token is a repo path worth checking: path-shaped, rooted at one of
 * the repo's top-level entries, and not a placeholder.
 */
export function isRepoPathCandidate(token: string, topLevel: ReadonlySet<string>): boolean {
  if (!PATH_TOKEN.test(token) || PLACEHOLDER.test(token)) return false
  if (token.startsWith('/') || token.startsWith('../')) return false
  if (token.includes('node_modules')) return false
  return topLevel.has(token.split('/')[0])
}

function pushPathTokens(text: string, line: number, topLevel: ReadonlySet<string>, out: DocRef[]): void {
  for (const word of text.split(/[\s'"()]+/)) {
    // `--flag=path` names a path; `VAR=value` is a value that merely looks like one.
    const eq = word.indexOf('=')
    if (eq >= 0 && !word.startsWith('--')) continue
    const raw = eq >= 0 ? word.slice(eq + 1) : word
    let token = cleanPathToken(raw)
    // `.github/labels.` in code names a family of files by prefix: check it as a glob.
    if (/[.\-_]$/.test(raw.replace(/[),;:'"]+$/, ''))) token = `${token.replace(/\/$/, '')}${raw.endsWith('.') ? '.' : ''}*`
    if (token && isRepoPathCandidate(token, topLevel)) out.push({ kind: 'path', ref: token.replace(/\/$/, ''), line })
  }
}

function pushCommands(text: string, line: number, out: DocRef[]): void {
  for (const m of text.matchAll(BUN_RUN)) {
    const name = m[1]
    // `bun run scripts/x.ts` runs a file, not a package.json script: the path check owns it.
    if (/[/]|\.(?:ts|js|mjs|sh)$/.test(name) || !/[A-Za-z0-9]/.test(name)) continue
    // `bun run ios:*` / `bun run test:` name a family of scripts by prefix.
    const family = /:\*?$/.test(name) || text.slice((m.index ?? 0) + m[0].length).startsWith('*')
    out.push({ kind: 'command', ref: family ? `${name.replace(/\*$/, '')}*` : name, line })
  }
}

function pushRoutes(text: string, line: number, out: DocRef[]): void {
  for (const m of text.matchAll(ROUTE)) out.push({ kind: 'route', ref: m[1], line })
}

/** Every checkable reference in a doc, in line order, deduplicated per (kind, ref, line). */
export function extractRefs(text: string, topLevel: ReadonlySet<string>): DocRef[] {
  const lines = blankFrontMatter(text.split('\n'))
  const fenced = fenceMask(lines)
  const langs = fenceLangs(lines)
  const out: DocRef[] = []
  lines.forEach((l, i) => {
    const line = i + 1
    if (fenced[i]) {
      if (/^\s*(```|~~~)/.test(l)) return
      pushPathTokens(l, line, topLevel, out)
      pushCommands(l, line, out)
      pushRoutes(l, line, out)
      for (const m of l.matchAll(ENV_IN_CODE)) out.push({ kind: 'env', ref: m[1] ?? m[2], line })
      const lang = langs[i]
      const yaml = lang === 'yaml' || lang === 'yml' ? YAML_KEY.exec(l) : null
      if (yaml) out.push({ kind: 'config', ref: yaml[1], line })
      return
    }
    for (const m of l.matchAll(INLINE_CODE)) {
      const span = m[1].trim()
      pushPathTokens(span, line, topLevel, out)
      pushCommands(span, line, out)
      const assign = /^([A-Z][A-Z0-9_]*)=/.exec(span)
      const bare = span.replace(/^\$\{?|\}$/g, '')
      if (ENV_NAME.test(bare)) out.push({ kind: 'env', ref: bare, line })
      else if (assign && ENV_NAME.test(assign[1])) out.push({ kind: 'env', ref: assign[1], line })
      else if (SNAKE_KEY.test(span)) out.push({ kind: 'config', ref: span, line })
    }
    pushRoutes(l.replace(/\]\([^)]*\)/g, ']()'), line, out)
  })
  const local = new Set<string>()
  for (const m of text.matchAll(LOCAL_VAR)) local.add(m[1] ?? m[2] ?? m[3])
  const seen = new Set<string>()
  return out.filter((r) => {
    if (r.kind === 'env' && local.has(r.ref)) return false
    const key = `${r.kind}\0${r.ref}\0${r.line}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const MD_LINK = /!?\[(?:[^\]\\]|\\.)*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^)]*["'])?\s*\)/g
const REF_DEF = /^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s+["'(].*)?$/
const HTML_LINK = /\b(?:href|src)=["']([^"']+)["']/g

/** Link targets outside fenced blocks and inline code. */
export function extractLinks(text: string): DocLink[] {
  const lines = blankFrontMatter(text.split('\n'))
  const fenced = fenceMask(lines)
  const out: DocLink[] = []
  lines.forEach((raw, i) => {
    if (fenced[i]) return
    const l = raw.replace(INLINE_CODE, '``')
    for (const m of l.matchAll(MD_LINK)) out.push({ target: m[1], line: i + 1 })
    for (const m of l.matchAll(HTML_LINK)) out.push({ target: m[1], line: i + 1 })
    const def = REF_DEF.exec(l)
    if (def) out.push({ target: def[1], line: i + 1 })
  })
  return out
}

export function extractHeadings(text: string): Heading[] {
  const lines = blankFrontMatter(text.split('\n'))
  const fenced = fenceMask(lines)
  const out: Heading[] = []
  lines.forEach((l, i) => {
    if (fenced[i]) return
    const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l)
    if (m) out.push({ level: m[1].length, text: m[2], line: i + 1 })
  })
  return out
}

/**
 * Drops `<...>` spans in one linear pass. Nothing is rendered or re-parsed: the
 * result only feeds the slug whitelist below, which removes every `<` and `>`
 * that survives (unterminated or nested tags), so the output is inert text.
 */
function dropTagSpans(text: string): string {
  let out = ''
  let inTag = false
  for (const ch of text) {
    if (inTag) inTag = ch !== '>'
    else if (ch === '<') inTag = true
    else out += ch
  }
  return out
}

/** GitHub's heading slug (github-slugger, which Astro also uses), before de-duplication. */
export function slugify(heading: string): string {
  return dropTagSpans(heading)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-')
}

/** Every anchor a doc defines: heading slugs (with -1, -2 suffixes for repeats) and explicit ids. */
export function anchorsOf(text: string): Set<string> {
  const anchors = new Set<string>()
  const counts = new Map<string, number>()
  for (const h of extractHeadings(text)) {
    const custom = /\{#([^}]+)\}\s*$/.exec(h.text)
    if (custom) {
      anchors.add(custom[1])
      continue
    }
    const base = slugify(h.text)
    const n = counts.get(base) ?? 0
    counts.set(base, n + 1)
    anchors.add(n === 0 ? base : `${base}-${n}`)
  }
  for (const m of text.matchAll(/<a\s+(?:[^>]*\s)?(?:id|name)=["']([^"']+)["']/g)) anchors.add(m[1])
  return anchors
}

/** A route with every parameter spelling (`:id`, `{id}`, `<id>`, `*`) collapsed to `:`, no trailing slash. */
export function normalizeRoute(route: string): string {
  const trimmed = route.replace(/[?#].*$/, '').replace(/\/+$/, '')
  return trimmed
    .split('/')
    .map((seg) => (/^(?::[^/]*|\{[^}]*\}|<[^>]*>|\*)$/.test(seg) ? ':' : seg))
    .join('/')
}

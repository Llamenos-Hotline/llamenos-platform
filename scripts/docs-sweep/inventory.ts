#!/usr/bin/env bun
/**
 * inventory.ts — the deterministic half of the weekly docs sweep.
 *
 * The `docs-sweep` skill (.claude/skills/docs-sweep/SKILL.md) runs this first
 * and hands each researcher subagent its area's slice of the JSON, so no model
 * spends tool calls on work a script does exactly:
 *
 *   - the in-scope docs, by area (config.ts), plus tracked Markdown no area claims;
 *   - references in those docs to repo paths, `bun run` scripts, env vars,
 *     config keys and API routes that the current tree no longer has;
 *   - broken relative links and anchors (repo links, and site URLs in site content);
 *   - site pages whose translation is missing or older than the English source,
 *     by git last-change time (reported, never edited);
 *   - code areas changed since the last sweep whose mapped docs did not change.
 *
 * Usage:
 *   bun scripts/docs-sweep/inventory.ts [--out FILE] [--slices DIR] [--state FILE] [--since-days N] [--deep-dive AREA]
 *   bun scripts/docs-sweep/inventory.ts record --deep-dive AREA [--commit SHA] [--state FILE]
 *
 * `record` is run by the skill once a sweep is finished: it stores the commit
 * the sweep inspected and the deep-dive area, which is what the next run diffs
 * from and rotates past. The state file defaults to
 * ~/.llamenos-fleet/docs-sweep/state.json; it is machine-local, never in git.
 *
 * Every finding is a CANDIDATE. The env, config and route checks are name
 * lookups against the tree, not semantics: the skill's researchers confirm each
 * one before anything is edited.
 *
 * Node built-ins and Bun only; git is reached through the `Git` port, so tests
 * drive every rule with a fake and synthetic files.
 */
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { CONFIG, type SweepConfig } from './config'
import { anchorsOf, extractLinks, extractRefs, normalizeRoute, type RefKind } from './markdown'

// ── Git port ────────────────────────────────────────────────────────────────

export interface Git {
  /** Tracked files, repo-relative POSIX paths. */
  lsFiles(): string[]
  head(): string
  /** The newest commit on HEAD's first-parent line older than `isoDate`, or null. */
  revBefore(isoDate: string): string | null
  isAncestor(commit: string, of: string): boolean
  /** Files changed between two commits. */
  diffNames(base: string, head: string): string[]
  commitCount(base: string, head: string): number
  /** `<short sha> <subject>` for commits in base..head touching any of `paths`. */
  subjects(base: string, head: string, paths: readonly string[], limit: number): string[]
  /** Last-change unix time (seconds) of every file under `pathspec`. */
  lastChangeTimes(pathspec: string): Map<string, number>
  /** The subset of `paths` git ignores (generated output the docs may rightly name). */
  ignored(paths: readonly string[]): Set<string>
}

/** The empty tree: the diff base when history is shorter than the window. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

export function spawnGit(root: string): Git {
  const run = (args: string[], input?: string): { ok: boolean; out: string } => {
    const r = Bun.spawnSync(['git', ...args], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
      stdin: input === undefined ? 'ignore' : new TextEncoder().encode(input),
    })
    return { ok: r.exitCode === 0, out: r.stdout.toString() }
  }
  const must = (args: string[]): string => {
    const r = run(args)
    if (!r.ok) throw new Error(`git ${args.join(' ')} failed in ${root}`)
    return r.out
  }
  const lines = (s: string): string[] => s.split('\n').filter(Boolean)
  return {
    lsFiles: () => lines(must(['-c', 'core.quotePath=false', 'ls-files'])),
    head: () => must(['rev-parse', 'HEAD']).trim(),
    revBefore: (iso) => run(['rev-list', '-1', '--first-parent', `--before=${iso}`, 'HEAD']).out.trim() || null,
    isAncestor: (commit, of) => run(['merge-base', '--is-ancestor', commit, of]).ok,
    diffNames: (base, head) => lines(must(['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', base, head])),
    commitCount: (base, head) =>
      base === EMPTY_TREE ? Number(must(['rev-list', '--count', head]).trim()) : Number(must(['rev-list', '--count', `${base}..${head}`]).trim()),
    subjects: (base, head, paths, limit) => {
      if (paths.length === 0) return []
      const range = base === EMPTY_TREE ? head : `${base}..${head}`
      return lines(must(['log', `--max-count=${limit}`, '--format=%h %s', range, '--', ...paths]))
    },
    lastChangeTimes: (pathspec) => {
      const out = must(['-c', 'core.quotePath=false', 'log', '--no-renames', '--format=@@%ct', '--name-only', 'HEAD', '--', pathspec])
      const times = new Map<string, number>()
      let t = 0
      for (const l of lines(out)) {
        if (l.startsWith('@@')) t = Number(l.slice(2))
        else if (!times.has(l)) times.set(l, t)
      }
      return times
    },
    ignored: (paths) => {
      if (paths.length === 0) return new Set()
      // Exit 1 means "none ignored": not a failure.
      return new Set(lines(run(['check-ignore', '--no-index', '--stdin'], paths.join('\n') + '\n').out))
    },
  }
}

// ── Doc classification ──────────────────────────────────────────────────────

const globCache = new Map<string, Bun.Glob>()
export function matches(path: string, globs: readonly string[]): boolean {
  return globs.some((g) => {
    let glob = globCache.get(g)
    if (!glob) {
      glob = new Bun.Glob(g)
      globCache.set(g, glob)
    }
    return glob.match(path)
  })
}

/** The locale of a site content file (`site/src/content/<collection>/<locale>/…`), or null. */
export function siteLocaleOf(path: string, config: SweepConfig): string | null {
  const prefix = `${config.site.contentRoot}/`
  if (!path.startsWith(prefix)) return null
  const [collection, locale, ...rest] = path.slice(prefix.length).split('/')
  if (rest.length === 0) return null
  const localized = config.site.collections.some((c) => c.collection === collection && c.localized)
  return localized ? locale : null
}

const isMarkdown = (path: string): boolean => /\.md(?:x|\.source)?$/.test(path)
const isDoc = (path: string, config: SweepConfig): boolean => isMarkdown(path) || config.extraDocs.includes(path)

export interface Classification {
  areas: Record<string, string[]>
  unmapped: string[]
}

export function classifyDocs(files: readonly string[], config: SweepConfig): Classification {
  const areas: Record<string, string[]> = Object.fromEntries(config.areas.map((a) => [a.id, []]))
  const unmapped: string[] = []
  for (const f of files) {
    if (!isDoc(f, config) || matches(f, config.exclude)) continue
    const locale = siteLocaleOf(f, config)
    if (locale !== null && locale !== config.site.defaultLocale) continue
    const area = config.areas.find((a) => matches(f, a.include))
    if (area) areas[area.id].push(f)
    else unmapped.push(f)
  }
  return { areas, unmapped }
}

// ── What the tree has ───────────────────────────────────────────────────────

const BINARY_EXT = /\.(?:png|jpe?g|gif|webp|ico|icns|svg|pdf|zip|gz|tgz|xz|jar|keystore|jks|p12|der|ttf|otf|woff2?|mp3|mp4|wav|ogg|webm|mov|lockb|bin|so|dylib|a|o|car|pptx|odp|sqlite|db)$/i

export interface TreeIndex {
  files: Set<string>
  dirs: Set<string>
  topLevel: Set<string>
  /** Every identifier-shaped token in tracked non-Markdown text. */
  identifiers: Set<string>
  /** package.json script name → the package.json files that define it. */
  scripts: Map<string, string[]>
  routes: RouteIndex
}

export interface RouteEdge {
  parent: string
  /** Mount path, normalized and split into segments (empty for a `.route('/', x)` mount). */
  path: string[]
  child: string
}

export interface RouteIndex {
  /** `parent.route('/path', child)` mounts, by the variable names written at the call. */
  edges: RouteEdge[]
  /** Routers that mount others and are mounted by none: where a request enters. */
  roots: string[]
  /** Handler paths by the variable they were declared on (`notes.get('/:id')` → notes). */
  owned: Map<string, string[][]>
  /** `path:` in OpenAPI route definitions: attached by `.openapi()`, so their owner is unknown. */
  unowned: string[][]
  /** Every handler path, from every router. */
  leaves: string[][]
}

const segs = (route: string): string[] => normalizeRoute(route).split('/').filter(Boolean)

export function buildRouteIndex(sources: ReadonlyMap<string, string>): RouteIndex {
  const edges: RouteEdge[] = []
  const owned = new Map<string, string[][]>()
  const leaves = new Map<string, string[]>()
  const unowned = new Map<string, string[]>()
  for (const text of sources.values()) {
    for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*)\.route\(\s*['"`](\/[^'"`$]*)['"`]\s*,\s*([A-Za-z_$][\w$.]*)/g)) {
      edges.push({ parent: m[1], path: segs(m[2]), child: m[3] })
    }
    for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*)\.(?:get|post|put|patch|delete|all|on)\(\s*['"`](\/[^'"`$]*)['"`]/g)) {
      owned.set(m[1], [...(owned.get(m[1]) ?? []), segs(m[2])])
      leaves.set(m[2], segs(m[2]))
    }
    for (const m of text.matchAll(/\bpath:\s*['"`](\/[^'"`$]*)['"`]/g)) {
      unowned.set(m[1], segs(m[1]))
      leaves.set(m[1], segs(m[1]))
    }
  }
  const children = new Set(edges.map((e) => e.child))
  const roots = [...new Set(edges.map((e) => e.parent))].filter((p) => !children.has(p))
  return { edges, roots, owned, unowned: [...unowned.values()], leaves: [...leaves.values()] }
}

const segEq = (doc: string, code: string): boolean => doc === code || doc === ':' || code === ':' || code === '*'

/**
 * Whether the documented route is spelled by a chain of mounts from an entry
 * router, ending in a handler. The mount chain is followed exactly, by the
 * variable names at each `.route()` call. A router declared in the scanned
 * code (it mounts others or has handlers) contributes only its own handlers;
 * an imported router is opaque (its variable name differs from the one its
 * file declares), so any router's handler may end the chain there — except
 * that one mounted at `/` must still start with a literal, or a bare `/:id`
 * handler somewhere would "spell" every route. So a removed prefix is caught,
 * a removed handler only when no router still has one of that shape: a miss
 * is cheaper than a false alarm.
 */
export function routeExists(route: string, apiPrefix: string, index: RouteIndex): boolean {
  const full = normalizeRoute(route).split('/').filter(Boolean)
  const prefix = apiPrefix.split('/').filter(Boolean)
  const stripped = prefix.every((p, k) => full[k] === p) ? full.slice(prefix.length) : null
  const declared = new Set([...index.edges.map((e) => e.parent), ...index.owned.keys()])
  const spells = (doc: string[]): boolean => {
    const memo = new Map<string, boolean>()
    const go = (router: string, i: number, consumed: boolean, depth: number): boolean => {
      const key = `${router}:${i}:${consumed}`
      const hit = memo.get(key)
      if (hit !== undefined) return hit
      memo.set(key, false) // an empty-path mount cycle must terminate
      const candidates = declared.has(router) ? [...(index.owned.get(router) ?? []), ...index.unowned] : index.leaves
      let ok = doc[i] === '...' || doc[i] === '*'
      ok ||= candidates.some(
        (l) =>
          l.length === doc.length - i &&
          (consumed || declared.has(router) || (l.length > 0 && l[0] !== ':' && l[0] !== '*')) &&
          l.every((s, k) => segEq(doc[i + k], s)),
      )
      ok ||=
        depth < 8 &&
        index.edges.some(
          (e) =>
            e.parent === router &&
            e.path.length <= doc.length - i &&
            e.path.every((s, k) => segEq(doc[i + k], s)) &&
            go(e.child, i + e.path.length, e.path.length > 0, depth + 1),
        )
      memo.set(key, ok)
      return ok
    }
    return index.roots.some((r) => go(r, 0, false, 0))
  }
  return spells(full) || (stripped !== null && spells(stripped))
}

/** Open once and work from the handle: null for a missing, unreadable, directory or oversize file. */
function readSmallText(abs: string): string | null {
  let fd: number | undefined
  try {
    fd = openSync(abs, 'r')
    if (fstatSync(fd).size > 2_000_000) return null
    return readFileSync(fd, 'utf8')
  } catch {
    return null // a tracked file deleted in the working tree, or a directory
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function buildTreeIndex(root: string, files: readonly string[], config: SweepConfig): TreeIndex {
  const fileSet = new Set(files)
  const dirs = new Set<string>()
  for (const f of files) {
    const parts = f.split('/')
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
  }
  const topLevel = new Set(files.map((f) => f.split('/')[0]))
  const identifiers = new Set<string>()
  const scripts = new Map<string, string[]>()
  const routeSources = new Map<string, string>()
  for (const f of files) {
    if (isMarkdown(f) || BINARY_EXT.test(f)) continue
    const abs = join(root, f)
    const text = readSmallText(abs)
    if (text === null) continue
    if (text.slice(0, 4096).includes('\0')) continue
    for (const m of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) identifiers.add(m[0])
    if (f === 'package.json' || f.endsWith('/package.json')) {
      try {
        const pkg = JSON.parse(text) as { scripts?: Record<string, string> }
        for (const name of Object.keys(pkg.scripts ?? {})) scripts.set(name, [...(scripts.get(name) ?? []), f])
      } catch {
        // A fixture or template package.json that is not JSON defines no scripts.
      }
    }
    if (matches(f, config.routeSources)) routeSources.set(f, text)
  }
  return { files: fileSet, dirs, topLevel, identifiers, scripts, routes: buildRouteIndex(routeSources) }
}

// ── Reference and link checks ───────────────────────────────────────────────

export interface StaleRef {
  doc: string
  line: number
  kind: RefKind
  ref: string
}

export interface BrokenLink {
  doc: string
  line: number
  target: string
  reason: 'missing-file' | 'missing-anchor' | 'missing-site-route'
}

/** Whether a repo path (file, directory, or glob) exists in the tree. */
export function pathExists(path: string, tree: TreeIndex): boolean {
  const p = path.replace(/\/$/, '')
  if (/[*{[]/.test(p)) {
    const glob = new Bun.Glob(p)
    for (const f of tree.files) if (glob.match(f)) return true
    for (const d of tree.dirs) if (glob.match(d)) return true
    return false
  }
  return tree.files.has(p) || tree.dirs.has(p)
}

export interface SiteIndex {
  staticRoutes: Set<string>
  /** Non-default locales: the URL prefixes `[lang]` expands to. */
  locales: Set<string>
}

/** The routes Astro serves from non-dynamic files under the pages root, `[lang]` expanded. */
export function buildSiteIndex(files: readonly string[], config: SweepConfig): SiteIndex {
  // `[lang]` routes serve the non-default locales; the default locale is unprefixed.
  const locales = new Set<string>()
  for (const f of files) {
    const l = siteLocaleOf(f, config)
    if (l && l !== config.site.defaultLocale) locales.add(l)
  }
  const staticRoutes = new Set<string>()
  const prefix = `${config.site.pagesRoot}/`
  for (const f of files) {
    if (!f.startsWith(prefix) || !/\.(?:astro|ts|md)$/.test(f)) continue
    const parts = f.slice(prefix.length).replace(/\.(?:astro|ts|md)$/, '').split('/')
    if (parts[parts.length - 1] === 'index') parts.pop()
    if (parts.some((p) => p.startsWith('[') && p !== '[lang]')) continue
    const expand = parts.includes('[lang]') ? [...locales].map((l) => parts.map((p) => (p === '[lang]' ? l : p))) : [parts]
    for (const p of expand) staticRoutes.add(`/${p.join('/')}`)
  }
  return { staticRoutes, locales }
}

/**
 * Resolve a site URL to the content file that renders it. Returns the file
 * (for anchor checks), `true` for a route with no content file to inspect
 * (a static page or public asset), or null when nothing serves it.
 */
export function resolveSiteUrl(url: string, tree: TreeIndex, site: SiteIndex, config: SweepConfig): string | true | null {
  const path = url.replace(/[?#].*$/, '').replace(/\/+$/, '') || '/'
  if (site.staticRoutes.has(path)) return true
  if (tree.files.has(`${config.site.publicRoot}${path}`)) return true
  const parts = path.split('/').filter(Boolean)
  let lang = config.site.defaultLocale
  if (parts.length > 0 && site.locales.has(parts[0])) lang = parts.shift() as string
  const rest = `/${parts.join('/')}`
  if (site.staticRoutes.has(rest)) return true
  for (const c of config.site.collections) {
    if (!rest.startsWith(c.urlPrefix)) continue
    const slug = rest.slice(c.urlPrefix.length)
    if (!slug) continue
    const bases = c.localized
      ? [`${config.site.contentRoot}/${c.collection}/${lang}/${slug}`, `${config.site.contentRoot}/${c.collection}/${config.site.defaultLocale}/${slug}`]
      : [`${config.site.contentRoot}/${c.collection}/${slug}`]
    for (const b of bases) for (const f of [`${b}.md`, `${b}/index.md`]) if (tree.files.has(f)) return f
  }
  return null
}

export interface CheckContext {
  root: string
  tree: TreeIndex
  site: SiteIndex
  config: SweepConfig
  readDoc: (path: string) => string
}

const isSiteContent = (doc: string, config: SweepConfig): boolean => doc.startsWith(`${config.site.contentRoot}/`)

export function checkRefs(doc: string, text: string, ctx: CheckContext): StaleRef[] {
  const out: StaleRef[] = []
  const docDir = posix.dirname(doc)
  for (const r of extractRefs(text, ctx.tree.topLevel)) {
    let ok: boolean
    switch (r.kind) {
      case 'path':
        ok = pathExists(r.ref, ctx.tree) || pathExists(posix.join(docDir, r.ref), ctx.tree)
        break
      case 'command': {
        const family = r.ref.endsWith('*') ? r.ref.slice(0, -1) : null
        ok = family === null ? ctx.tree.scripts.has(r.ref) : [...ctx.tree.scripts.keys()].some((s) => s.startsWith(family))
        break
      }
      case 'env':
        ok = ctx.config.ambientEnv.includes(r.ref) || ctx.tree.identifiers.has(r.ref)
        break
      case 'config':
        ok = ctx.tree.identifiers.has(r.ref)
        break
      case 'route':
        ok = routeExists(r.ref, ctx.config.apiPrefix, ctx.tree.routes)
        break
    }
    if (!ok) out.push({ doc, line: r.line, kind: r.kind, ref: r.ref })
  }
  return out
}

const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i

export function checkLinks(doc: string, text: string, ctx: CheckContext): BrokenLink[] {
  const out: BrokenLink[] = []
  const anchorCache = new Map<string, Set<string>>()
  const anchors = (file: string): Set<string> => {
    let a = anchorCache.get(file)
    if (!a) {
      a = anchorsOf(file === doc ? text : ctx.readDoc(file))
      anchorCache.set(file, a)
    }
    return a
  }
  const hasAnchor = (file: string, anchor: string): boolean =>
    !isMarkdown(file) || anchors(file).has(anchor) || anchors(file).has(anchor.toLowerCase())
  for (const { target, line } of extractLinks(text)) {
    const repoUrl = ctx.config.repoUrlPattern.exec(target)
    let raw: string
    if (repoUrl) raw = `/${repoUrl[1]}${repoUrl[2] ?? ''}`
    else if (EXTERNAL.test(target)) continue
    else raw = target
    let decoded: string
    try {
      decoded = decodeURIComponent(raw)
    } catch {
      decoded = raw
    }
    const hashAt = decoded.indexOf('#')
    const pathPart = (hashAt < 0 ? decoded : decoded.slice(0, hashAt)).replace(/\?.*$/, '')
    const anchor = hashAt < 0 ? '' : decoded.slice(hashAt + 1)
    if (pathPart === '') {
      if (anchor && !hasAnchor(doc, anchor)) out.push({ doc, line, target, reason: 'missing-anchor' })
      continue
    }
    if (!repoUrl && isSiteContent(doc, ctx.config) && pathPart.startsWith('/')) {
      const file = resolveSiteUrl(pathPart, ctx.tree, ctx.site, ctx.config)
      if (file === null) out.push({ doc, line, target, reason: 'missing-site-route' })
      else if (anchor && typeof file === 'string' && !hasAnchor(file, anchor)) out.push({ doc, line, target, reason: 'missing-anchor' })
      continue
    }
    const resolved = pathPart.startsWith('/') ? pathPart.slice(1) : posix.normalize(posix.join(posix.dirname(doc), pathPart))
    const file = resolved.replace(/\/$/, '')
    if (file.startsWith('..')) continue // outside the repo: not ours to judge
    if (!ctx.tree.files.has(file) && !ctx.tree.dirs.has(file)) {
      out.push({ doc, line, target, reason: 'missing-file' })
      continue
    }
    if (anchor && ctx.tree.files.has(file) && !hasAnchor(file, anchor)) out.push({ doc, line, target, reason: 'missing-anchor' })
  }
  return out
}

// ── Locales ─────────────────────────────────────────────────────────────────

export interface LocaleCollectionReport {
  collection: string
  englishPages: number
  locales: string[]
  /** English pages with no translation in any locale. */
  untranslated: string[]
  /** English page → locales missing it (pages missing everywhere are in `untranslated`). */
  missing: Record<string, string[]>
  /** English page → locales whose translation last changed before the English page did. */
  stale: Record<string, { locale: string; behindDays: number }[]>
}

export function localeReport(files: readonly string[], lastChange: ReadonlyMap<string, number>, config: SweepConfig): LocaleCollectionReport[] {
  const { contentRoot, defaultLocale } = config.site
  const fileSet = new Set(files)
  const allLocales = new Set<string>()
  for (const f of files) {
    const l = siteLocaleOf(f, config)
    if (l && l !== defaultLocale) allLocales.add(l)
  }
  const locales = [...allLocales].sort()
  return config.site.translatedCollections.map((collection) => {
    const base = `${contentRoot}/${collection}/${defaultLocale}/`
    const english = files.filter((f) => f.startsWith(base) && f.endsWith('.md')).sort()
    const report: LocaleCollectionReport = { collection, englishPages: english.length, locales, untranslated: [], missing: {}, stale: {} }
    for (const en of english) {
      const rel = en.slice(base.length)
      const enTime = lastChange.get(en) ?? 0
      const missing: string[] = []
      const stale: { locale: string; behindDays: number }[] = []
      for (const l of locales) {
        const tr = `${contentRoot}/${collection}/${l}/${rel}`
        if (!fileSet.has(tr)) missing.push(l)
        else {
          const trTime = lastChange.get(tr) ?? 0
          if (trTime < enTime) stale.push({ locale: l, behindDays: Math.ceil((enTime - trTime) / 86400) })
        }
      }
      if (locales.length > 0 && missing.length === locales.length) report.untranslated.push(en)
      else if (missing.length > 0) report.missing[en] = missing
      if (stale.length > 0) report.stale[en] = stale
    }
    return report
  })
}

// ── Drift since the last sweep ──────────────────────────────────────────────

export interface DriftCandidate {
  id: string
  docs: readonly string[]
  changedCode: string[]
  changedCodeCount: number
  commits: string[]
}

export function driftReport(changed: readonly string[], config: SweepConfig, subjects: (paths: readonly string[]) => string[]): DriftCandidate[] {
  const out: DriftCandidate[] = []
  for (const entry of config.drift) {
    const code = changed.filter((f) => !isMarkdown(f) && matches(f, entry.code))
    if (code.length === 0) continue
    if (changed.some((f) => matches(f, entry.docs))) continue
    out.push({ id: entry.id, docs: entry.docs, changedCode: code.slice(0, 25), changedCodeCount: code.length, commits: subjects(code.slice(0, 200)) })
  }
  return out
}

// ── State and rotation ──────────────────────────────────────────────────────

export interface SweepRecord {
  commit: string
  at: string
  deepDive: string
}

export interface SweepState {
  version: 1
  lastSweep: SweepRecord | null
  history: SweepRecord[]
}

export const DEFAULT_STATE_PATH = join(homedir(), '.llamenos-fleet', 'docs-sweep', 'state.json')

export function loadState(path: string): SweepState {
  if (!existsSync(path)) return { version: 1, lastSweep: null, history: [] }
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<SweepState>
  if (parsed.version !== 1) throw new Error(`${path}: unknown state version ${String(parsed.version)}`)
  return { version: 1, lastSweep: parsed.lastSweep ?? null, history: parsed.history ?? [] }
}

/** The area after the last deep-dive, in config order; the first area on a first run. */
export function nextDeepDive(state: SweepState, config: SweepConfig): string {
  const ids = config.areas.map((a) => a.id)
  const last = state.lastSweep ? ids.indexOf(state.lastSweep.deepDive) : -1
  return ids[(last + 1) % ids.length]
}

export function recordSweep(state: SweepState, record: SweepRecord, keep = 52): SweepState {
  return { version: 1, lastSweep: record, history: [...state.history, record].slice(-keep) }
}

// ── The report ──────────────────────────────────────────────────────────────

export interface AreaSlice {
  title: string
  researcherModel: 'sonnet' | 'opus'
  docs: string[]
  /** In-scope docs that changed since the base: the since-last-sweep review slice. */
  changedDocs: string[]
  staleRefs: StaleRef[]
  brokenLinks: BrokenLink[]
  /** Drift candidate ids whose mapped docs include a doc in this area. */
  drift: string[]
}

export interface Inventory {
  generatedAt: string
  head: string
  base: { commit: string; source: 'state' | 'window'; sinceDays?: number; commits: number }
  deepDive: string
  areas: Record<string, AreaSlice>
  unmapped: string[]
  drift: DriftCandidate[]
  locales: LocaleCollectionReport[]
  summary: {
    docs: number
    staleRefs: Record<RefKind, number>
    brokenLinks: number
    driftCandidates: number
    staleTranslations: number
    missingTranslations: number
  }
}

export interface InventoryOptions {
  root: string
  git: Git
  state: SweepState
  config?: SweepConfig
  now?: Date
  sinceDays?: number
  deepDive?: string
}

export function buildInventory(opts: InventoryOptions): Inventory {
  const config = opts.config ?? CONFIG
  const now = opts.now ?? new Date()
  const { root, git, state } = opts
  const files = git.lsFiles()
  const head = git.head()

  let base: Inventory['base']
  const last = state.lastSweep?.commit
  if (last && git.isAncestor(last, head)) base = { commit: last, source: 'state', commits: 0 }
  else {
    const sinceDays = opts.sinceDays ?? config.defaultSinceDays
    const before = git.revBefore(new Date(now.getTime() - sinceDays * 86400_000).toISOString())
    base = { commit: before ?? EMPTY_TREE, source: 'window', sinceDays, commits: 0 }
  }
  base.commits = git.commitCount(base.commit, head)
  const changed = git.diffNames(base.commit, head)

  const tree = buildTreeIndex(root, files, config)
  const site = buildSiteIndex(files, config)
  const readDoc = (p: string): string => {
    try {
      return readFileSync(join(root, p), 'utf8')
    } catch {
      return ''
    }
  }
  const ctx: CheckContext = { root, tree, site, config, readDoc }
  const { areas: byArea, unmapped } = classifyDocs(files, config)

  const drift = driftReport(changed, config, (paths) => git.subjects(base.commit, head, paths, 15))
  const changedSet = new Set(changed)

  const areas: Record<string, AreaSlice> = {}
  const missingPaths: StaleRef[] = []
  for (const a of config.areas) {
    const docs = byArea[a.id]
    const staleRefs: StaleRef[] = []
    const brokenLinks: BrokenLink[] = []
    for (const d of docs) {
      if (!isMarkdown(d)) continue
      const text = readDoc(d)
      staleRefs.push(...checkRefs(d, text, ctx))
      brokenLinks.push(...checkLinks(d, text, ctx))
    }
    missingPaths.push(...staleRefs.filter((r) => r.kind === 'path'))
    areas[a.id] = {
      title: a.title,
      researcherModel: a.researcherModel,
      docs,
      changedDocs: docs.filter((d) => changedSet.has(d)),
      staleRefs,
      brokenLinks,
      drift: drift.filter((c) => docs.some((d) => matches(d, c.docs))).map((c) => c.id),
    }
  }
  // A path git ignores is generated output (codegen, build dirs): the doc may rightly name it.
  const ignored = git.ignored([...new Set(missingPaths.map((r) => r.ref.replace(/[*{[].*$/, '')))])
  for (const slice of Object.values(areas)) {
    slice.staleRefs = slice.staleRefs.filter((r) => r.kind !== 'path' || !ignored.has(r.ref.replace(/[*{[].*$/, '')))
  }

  const siteTimes = git.lastChangeTimes(config.site.contentRoot)
  const locales = localeReport(files, siteTimes, config)

  const deepDive = opts.deepDive ?? nextDeepDive(state, config)
  if (!config.areas.some((a) => a.id === deepDive)) throw new Error(`unknown deep-dive area: ${deepDive}`)

  const allRefs = Object.values(areas).flatMap((s) => s.staleRefs)
  const count = (k: RefKind): number => allRefs.filter((r) => r.kind === k).length
  return {
    generatedAt: now.toISOString(),
    head,
    base,
    deepDive,
    areas,
    unmapped,
    drift,
    locales,
    summary: {
      docs: Object.values(areas).reduce((n, s) => n + s.docs.length, 0),
      staleRefs: { path: count('path'), command: count('command'), env: count('env'), config: count('config'), route: count('route') },
      brokenLinks: Object.values(areas).reduce((n, s) => n + s.brokenLinks.length, 0),
      driftCandidates: drift.length,
      staleTranslations: locales.reduce((n, c) => n + Object.values(c.stale).reduce((m, s) => m + s.length, 0), 0),
      missingTranslations: locales.reduce(
        (n, c) => n + Object.values(c.missing).reduce((m, s) => m + s.length, 0) + c.untranslated.length * c.locales.length,
        0,
      ),
    },
  }
}

/**
 * One researcher's input per area: the since-last-sweep slice (candidates and
 * drift, with changed docs as context), plus every doc for the deep-dive area.
 */
export interface AreaSliceFile {
  area: string
  title: string
  researcherModel: 'sonnet' | 'opus'
  deepDive: boolean
  base: Inventory['base']
  head: string
  docs: string[]
  changedDocs: string[]
  staleRefs: StaleRef[]
  brokenLinks: BrokenLink[]
  drift: DriftCandidate[]
  locales?: LocaleCollectionReport[]
}

export function areaSlices(inv: Inventory, localesArea = 'site'): AreaSliceFile[] {
  return Object.entries(inv.areas).map(([area, s]) => ({
    area,
    title: s.title,
    researcherModel: s.researcherModel,
    deepDive: area === inv.deepDive,
    base: inv.base,
    head: inv.head,
    docs: area === inv.deepDive ? s.docs : s.changedDocs,
    changedDocs: s.changedDocs,
    staleRefs: s.staleRefs,
    brokenLinks: s.brokenLinks,
    drift: inv.drift.filter((d) => s.drift.includes(d.id)),
    ...(area === localesArea ? { locales: inv.locales } : {}),
  }))
}

/** A slice has work for a researcher when it is the deep dive or carries any candidate. */
export const sliceHasWork = (s: AreaSliceFile): boolean =>
  s.deepDive || s.staleRefs.length + s.brokenLinks.length + s.drift.length > 0

// ── CLI ─────────────────────────────────────────────────────────────────────

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  if (i < 0) return undefined
  const v = args[i + 1]
  if (v === undefined || v.startsWith('--')) throw new Error(`${name} needs a value`)
  return v
}

function writeJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n')
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const root = flag(args, '--root') ?? join(import.meta.dir, '..', '..')
  const statePath = flag(args, '--state') ?? DEFAULT_STATE_PATH
  const git = spawnGit(root)
  if (args[0] === 'record') {
    const deepDive = flag(args, '--deep-dive')
    if (!deepDive || !CONFIG.areas.some((a) => a.id === deepDive)) {
      console.error(`record: --deep-dive must be one of ${CONFIG.areas.map((a) => a.id).join(', ')}`)
      process.exit(2)
    }
    const commit = flag(args, '--commit') ?? git.head()
    const next = recordSweep(loadState(statePath), { commit, at: new Date().toISOString(), deepDive })
    writeJson(statePath, next)
    console.log(`docs-sweep: recorded ${commit.slice(0, 12)} (deep-dive ${deepDive}) in ${statePath}; next deep-dive: ${nextDeepDive(next, CONFIG)}`)
  } else {
    const sinceDays = flag(args, '--since-days')
    const inventory = buildInventory({
      root,
      git,
      state: loadState(statePath),
      sinceDays: sinceDays === undefined ? undefined : Number(sinceDays),
      deepDive: flag(args, '--deep-dive'),
    })
    const out = flag(args, '--out')
    const slicesDir = flag(args, '--slices')
    if (slicesDir) for (const slice of areaSlices(inventory)) writeJson(join(slicesDir, `slice-${slice.area}.json`), slice)
    if (out) {
      writeJson(out, inventory)
      const s = inventory.summary
      console.log(
        `docs-sweep: ${s.docs} docs; stale refs ${JSON.stringify(s.staleRefs)}; ${s.brokenLinks} broken links; ` +
          `${s.driftCandidates} drift candidates; translations ${s.staleTranslations} stale, ${s.missingTranslations} missing; ` +
          `base ${inventory.base.commit.slice(0, 12)} (${inventory.base.source}, ${inventory.base.commits} commits); deep-dive ${inventory.deepDive} → ${out}`,
      )
    } else {
      process.stdout.write(JSON.stringify(inventory, null, 2) + '\n')
    }
  }
}

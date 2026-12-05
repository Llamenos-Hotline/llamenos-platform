import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * The `/api/...` routes the worker actually mounts, read from the worker's own
 * route registrations — never a hand-kept list (#3398).
 *
 * `apps/worker/app.ts` mounts routers onto Hono instances
 * (`api.route('/telephony', telephonyRoutes)`, `authenticated.route('/telephony',
 * webrtcRoutes)`, …); each router file registers its paths with
 * `.get/.post/.put/.patch/.delete/.all('/…')` and may mount further routers. This
 * walks that graph from the `/api` mount and returns one pattern per route,
 * e.g. `/api/telephony/call-status` or `/api/hubs/:hubId/shifts/:id`.
 *
 * A router file is read as one unit: every Hono instance in it contributes, and an
 * imported router identifier resolves to its file. That over-approximates (a
 * route can look mounted when it is not), never under-approximates, so a path this
 * reports as unmounted really is.
 */

interface Registration {
  path: string;
}
interface Mount {
  prefix: string;
  /** Either a local Hono variable in the same file, or an imported identifier. */
  target: string;
}
interface FileGraph {
  file: string;
  /** Local Hono instance name → what it registers and mounts. */
  instances: Map<string, { regs: Registration[]; mounts: Mount[] }>;
  /** Imported identifier → resolved absolute file. */
  imports: Map<string, string>;
  /**
   * Local `const x = importedFactory(...)` → the factory's file. A router built by
   * a factory (`createEntityRouter`) is not `new Hono` here, so its routes are the
   * factory file's (`PATCH /shifts/:id` is registered there, not in `shifts.ts`).
   */
  factories: Map<string, string>;
}

const METHODS = 'get|post|put|patch|delete|all|on';
const PATH_LITERAL = String.raw`['"\`]([^'"\`]*)['"\`]`;

function resolveModule(fromFile: string, spec: string): string | null {
  const base = resolve(dirname(fromFile), spec);
  for (const candidate of [`${base}.ts`, join(base, 'index.ts'), base]) {
    if (existsSync(candidate) && candidate.endsWith('.ts')) return candidate;
  }
  return null;
}

const graphCache = new Map<string, FileGraph>();

function parseFile(file: string): FileGraph {
  const cached = graphCache.get(file);
  if (cached) return cached;
  const src = readFileSync(file, 'utf8')
    // A commented-out registration is not a route. A `/*` glued to a path
    // segment ('/auth/*') is a wildcard in a string, not a comment opener.
    .replace(/(?<![\w'"`/])\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const graph: FileGraph = { file, instances: new Map(), imports: new Map(), factories: new Map() };
  graphCache.set(file, graph);

  for (const m of src.matchAll(/import\s+(?:type\s+)?([\w$]+)?\s*,?\s*(?:\{([^}]*)\})?\s*from\s+['"](\.[^'"]*)['"]/g)) {
    const resolved = resolveModule(file, m[3]!);
    if (!resolved) continue;
    if (m[1]) graph.imports.set(m[1], resolved);
    for (const named of (m[2] ?? '').split(',')) {
      const local = named.trim().split(/\s+as\s+/).pop()?.trim();
      if (local) graph.imports.set(local, resolved);
    }
  }

  for (const m of src.matchAll(/(?:const|let|var)\s+([\w$]+)\s*(?::[^=\n]+)?=\s*([\w$]+)\s*(?:<[^>\n]*>)?\s*\(/g)) {
    const factory = graph.imports.get(m[2]!);
    if (factory) graph.factories.set(m[1]!, factory);
  }

  for (const m of src.matchAll(/(?:const|let|var)\s+([\w$]+)\s*(?::[^=\n]+)?=\s*new\s+Hono\b/g)) {
    graph.instances.set(m[1]!, { regs: [], mounts: [] });
  }
  for (const m of src.matchAll(new RegExp(String.raw`\b([\w$]+)\s*\.\s*(?:${METHODS})\s*\(\s*${PATH_LITERAL}`, 'g'))) {
    graph.instances.get(m[1]!)?.regs.push({ path: m[2]! });
  }
  for (const m of src.matchAll(new RegExp(String.raw`\b([\w$]+)\s*\.\s*route\s*\(\s*${PATH_LITERAL}\s*,\s*([\w$.]+)`, 'g'))) {
    graph.instances.get(m[1]!)?.mounts.push({ prefix: m[2]!, target: m[3]!.split('.')[0]! });
  }
  return graph;
}

function join2(prefix: string, path: string): string {
  const p = `${prefix}/${path}`.replace(/\/+/g, '/');
  return p.length > 1 && p.endsWith('/') && !path.endsWith('/') ? p.slice(0, -1) : p;
}

function expandInstance(graph: FileGraph, name: string, prefix: string, out: Set<string>, mounts: Set<string>, seen: Set<string>): void {
  const key = `${graph.file}#${name}@${prefix}`;
  if (seen.has(key)) return;
  seen.add(key);
  const inst = graph.instances.get(name);
  if (!inst) return;
  for (const r of inst.regs) out.add(join2(prefix, r.path));
  for (const mount of inst.mounts) {
    const next = join2(prefix, mount.prefix);
    mounts.add(next);
    if (graph.instances.has(mount.target)) {
      expandInstance(graph, mount.target, next, out, mounts, seen);
      continue;
    }
    const imported = graph.imports.get(mount.target) ?? graph.factories.get(mount.target);
    if (!imported) continue;
    const child = parseFile(imported);
    for (const childName of child.instances.keys()) expandInstance(child, childName, next, out, mounts, seen);
  }
}

export interface MountedApi {
  /** Every route pattern under `/api`, e.g. `/api/telephony/call-status`. */
  routes: string[];
  /** Every router mount point under `/api`, e.g. `/api/telephony` — what a base URL names. */
  mounts: string[];
}

export function mountedApi(workerDir: string): MountedApi {
  graphCache.clear();
  const appGraph = parseFile(join(workerDir, 'app.ts'));
  const routes = new Set<string>();
  const mounts = new Set<string>();
  expandInstance(appGraph, 'app', '', routes, mounts, new Set());
  const underApi = (set: Set<string>) => [...set].filter((p) => p === '/api' || p.startsWith('/api/')).sort();
  return { routes: underApi(routes), mounts: underApi(mounts) };
}

const segments = (p: string): string[] => p.split('/').filter(Boolean);
const isPlaceholder = (s: string): boolean => /^(:|\{|<|\$|\.\.\.)/.test(s);

/** Does a documented path name a mounted route? `:id` / `{id}` / `<id>` stand for a path parameter. */
export function isMounted(documented: string, { routes: mounted, mounts }: MountedApi): boolean {
  // `/api/telephony`, `/api/hubs/:hubId/shifts/` and `/api/hubs/:hubId/audit/*` name a
  // mount point, not one route: they are right when a mounted route lies beneath.
  const prefixOnly = documented.endsWith('/') || documented.endsWith('/*');
  const doc = segments(documented.replace(/\/\*$/, ''));
  const sameShape = (pat: string[]) => pat.length === doc.length && doc.every((s, i) => (pat[i]!.startsWith(':') ? true : s === pat[i]));
  if (mounts.some((m) => sameShape(segments(m)))) return true;
  return mounted.some((pattern) => {
    const pat = segments(pattern);
    if (pat.includes('*')) {
      const head = pat.slice(0, pat.indexOf('*'));
      return doc.length >= head.length && head.every((s, i) => s.startsWith(':') || s === doc[i]);
    }
    if (prefixOnly ? pat.length < doc.length : pat.length !== doc.length) return false;
    return doc.every((s, i) => (pat[i]!.startsWith(':') ? true : isPlaceholder(s) ? false : s === pat[i]));
  });
}

export interface DocumentedPath {
  file: string;
  line: number;
  path: string;
}

// `https://host/api/...` and a bare `/api/...`. A bare path must not be the tail of
// a longer one (`/foo/api/x`, `./api`), so it cannot follow a word character.
const API_PATH = String.raw`/api(?:/[A-Za-z0-9_\-:{}<>$.*]*)*`;
const REFERENCE = new RegExp(String.raw`(?:https?://[^\s/\`'"<>)\]]+|(?<![\w./-]))(${API_PATH})`, 'g');

/** Every `/api/...` path a document names, with its 1-based line. Trailing sentence punctuation is not part of a path. */
export function documentedApiPaths(file: string, text: string): DocumentedPath[] {
  const found: DocumentedPath[] = [];
  text.split('\n').forEach((lineText, i) => {
    for (const m of lineText.matchAll(REFERENCE)) {
      const path = m[1]!.replace(/[.,;:]+$/, '');
      if (path === '/api') continue;
      found.push({ file, line: i + 1, path });
    }
  });
  return found;
}

// A router's own path written without the `/api` it is mounted under:
// `https://host/telephony/incoming`, or a bare `/telephony/incoming` in prose.
const BARE_PATH = /(?:https?:\/\/([^\s/`'"<>)\]]+)|(?<![\w./-]))(\/[A-Za-z0-9_\-:{}<>$.*]+(?:\/[A-Za-z0-9_\-:{}<>$.*]*)*)/g;

// Hosts that are not ours, whose own paths a guide may legitimately quote
// (`https://acme-v02.api.letsencrypt.org/directory` in a cert-manager issuer).
const THIRD_PARTY_HOST = /(^|\.)letsencrypt\.org$/;

/**
 * Paths a document names that no worker route is mounted at: an `/api/...` path
 * with no such route, and a router path written without its `/api` prefix (reported
 * as written, e.g. `/telephony/incoming`, when `/api/telephony/incoming` is mounted).
 */
export function findUnmounted(
  docs: ReadonlyArray<{ file: string; text: string }>,
  mounted: MountedApi,
): DocumentedPath[] {
  const found = docs.flatMap((d) => documentedApiPaths(d.file, d.text)).filter((p) => !isMounted(p.path, mounted));
  for (const d of docs) {
    d.text.split('\n').forEach((lineText, i) => {
      for (const m of lineText.matchAll(BARE_PATH)) {
        const path = m[2]!.replace(/[.,;:]+$/, '');
        // `https://github.com/...` leaves a bare `/` once the ellipsis is trimmed: no route.
        if (path === '/' || path === '/api' || path.startsWith('/api/')) continue;
        if (m[1] && THIRD_PARTY_HOST.test(m[1].replace(/:\d+$/, ''))) continue;
        if (isMounted(`/api${path}`, mounted)) found.push({ file: d.file, line: i + 1, path });
      }
    });
  }
  return found.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

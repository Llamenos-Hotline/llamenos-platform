/**
 * Shared by the tests that run against a BUILT site (`bun run build` first).
 */
import { readdir } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { defaultLang, languages } from '../src/i18n/config';

export const siteRoot = resolve(import.meta.dir, '..');
export const dist = join(siteRoot, 'dist');

export async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
}

export async function requireDist(): Promise<void> {
  if (!(await Bun.file(join(dist, 'docs', 'index.html')).exists())) {
    throw new Error(`no built docs under ${dist} — run \`bun run build\` in site/ first`);
  }
}

/** Every built docs HTML file: `docs/**` for English, `<lang>/docs/**` for the rest. */
export async function builtDocsPages(): Promise<{ file: string; url: string; lang: string; slug: string }[]> {
  const pages: { file: string; url: string; lang: string; slug: string }[] = [];
  for (const file of await walk(dist)) {
    const rel = relative(dist, file).split(sep);
    if (rel[rel.length - 1] !== 'index.html') continue;
    const dirs = rel.slice(0, -1);
    const lang = dirs[0] in languages && dirs[0] !== defaultLang && dirs[1] === 'docs' ? dirs[0] : dirs[0] === 'docs' ? defaultLang : undefined;
    if (!lang) continue;
    const slug = dirs.slice(lang === defaultLang ? 1 : 2).join('/') || 'index';
    pages.push({ file, url: `/${dirs.join('/')}`, lang, slug });
  }
  return pages.sort((a, b) => a.url.localeCompare(b.url));
}

/** A static server over dist/ that resolves `/x/` and `/x` the way Cloudflare Pages does. */
export function serveDist() {
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname);
      for (const candidate of [path, `${path}.html`, join(path, 'index.html')]) {
        const file = Bun.file(join(dist, candidate));
        if (!candidate.endsWith('/') && (await file.exists()) && !(await isDir(join(dist, candidate)))) {
          return new Response(file);
        }
      }
      return new Response('not found', { status: 404 });
    },
  });
}

async function isDir(path: string): Promise<boolean> {
  try {
    await readdir(path);
    return true;
  } catch {
    return false;
  }
}

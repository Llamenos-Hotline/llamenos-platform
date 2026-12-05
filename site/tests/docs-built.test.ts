/**
 * The navigation invariants, checked on the BUILT site: every docs HTML file in every locale.
 *
 *   bun run build && bun run test:built
 *
 * The oracle is the content directory, read independently of `buildDocsTree`: which pages exist,
 * which are translated, and where each sits come from the files, so a bug in the tree builder
 * cannot also hide itself here. The invariant is held PER NAVIGATION SURFACE — the sidebar, the
 * small-viewport docs menu, and the header's desktop and mobile menus — never "at least one" and
 * never "globally one": a page is legitimately current in each surface it appears in.
 * Whether a surface is `display:none` at a width needs CSS and so lives in docs-viewport.test.ts.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Window } from 'happy-dom';
import { defaultLang, languages } from '../src/i18n/config';
import { docsUi } from '../src/i18n/translations/docs-ui';
import { builtDocsPages, requireDist, siteRoot } from './dist';

const content = join(siteRoot, 'src', 'content');
const LANGS = Object.keys(languages);

const mdFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? mdFiles(join(dir, e.name)) : e.name.endsWith('.md') ? [join(dir, e.name)] : [],
  );
const slugOf = (base: string, file: string) =>
  relative(base, file).replace(/\.md$/, '').split('\\').join('/').replace(/(^|\/)index$/, '') || 'index';

/** Slugs a locale has its own content for. */
function ownSlugs(lang: string): Set<string> {
  const out = new Set<string>(['guides']); // the guides index is built from the locale's own strings
  const docsDir = join(content, 'docs', lang);
  for (const f of mdFiles(docsDir)) out.add(slugOf(docsDir, f));
  try {
    const guidesDir = join(content, 'guides', lang);
    for (const f of mdFiles(guidesDir)) out.add(`guides/${slugOf(guidesDir, f)}`);
  } catch {
    // a locale with no guides directory has no guides of its own
  }
  return out;
}

const englishSlugs = [...ownSlugs(defaultLang)].sort();
const own = new Map(LANGS.map(l => [l, ownSlugs(l)]));

/** `parent` / `hidden` straight from the English frontmatter, for the hidden-page expectation. */
function englishNav(slug: string): { section?: string; parent?: string; hidden?: boolean } {
  if (slug === 'guides') return {};
  if (slug.startsWith('guides/')) return { parent: 'guides' };
  const base = join(content, 'docs', 'en');
  const file = [join(base, `${slug === 'index' ? 'index' : slug}.md`), join(base, slug, 'index.md')].find(f => {
    try {
      readFileSync(f);
      return true;
    } catch {
      return false;
    }
  })!;
  const front = /^---\n([\s\S]*?)\n---/.exec(readFileSync(file, 'utf8'))![1];
  return (Bun.YAML.parse(front) as { nav: ReturnType<typeof englishNav> }).nav;
}

/** Where a page highlights: itself, or — for a hidden page — its nearest listed ancestor. */
function expectedCurrentSlug(slug: string): string {
  for (let at: string | undefined = slug; at !== undefined; at = englishNav(at).parent) {
    if (!englishNav(at).hidden) return at;
  }
  throw new Error(`hidden page "${slug}" has no listed ancestor`);
}
const isHidden = (slug: string) => englishNav(slug).hidden === true;

const hrefFor = (lang: string, slug: string) => {
  const base = lang === defaultLang ? '/docs' : `/${lang}/docs`;
  return slug === 'index' ? base : `${base}/${slug}`;
};

const window = new Window();
const parse = (html: string) => new window.DOMParser().parseFromString(html, 'text/html');

type Doc = ReturnType<typeof parse>;
interface Built {
  url: string;
  lang: string;
  slug: string;
  doc: Doc;
}
let built: Built[] = [];

beforeAll(async () => {
  await requireDist();
  built = (await builtDocsPages()).map(p => ({
    url: p.url,
    lang: p.lang,
    slug: p.slug,
    doc: parse(readFileSync(p.file, 'utf8')),
  }));
});

const SURFACES = {
  sidebar: '[data-docs-surface="sidebar"]',
  'docs menu': '[data-docs-surface="docs-menu"]',
  'header (desktop)': '[data-nav-surface="header-desktop"]',
  'header (mobile)': '[data-nav-surface="header-mobile"]',
} as const;

const currentLinks = (doc: Doc, selector: string) => {
  const surfaces = [...doc.querySelectorAll(selector)];
  expect(surfaces.length).toBe(1);
  return [...surfaces[0].querySelectorAll('[aria-current="page"]')];
};

describe('every docs page, in every locale', () => {
  test('all 22 locales are built, each with exactly the pages the content directory declares', () => {
    expect(LANGS.length).toBe(22);
    for (const lang of LANGS) {
      const slugs = built.filter(p => p.lang === lang).map(p => p.slug).sort();
      expect({ lang, slugs }).toEqual({ lang, slugs: englishSlugs });
    }
  });

  for (const [name, selector] of Object.entries(SURFACES)) {
    test(`${name}: exactly one aria-current="page", and it points where it should`, () => {
      const wrong: string[] = [];
      for (const { url, lang, slug, doc } of built) {
        const links = currentLinks(doc, selector);
        if (links.length !== 1) {
          wrong.push(`${url}: ${links.length} aria-current="page" in ${name}`);
          continue;
        }
        const expected = name.startsWith('header') ? hrefFor(lang, 'index') : hrefFor(lang, expectedCurrentSlug(slug));
        const actual = links[0].getAttribute('href');
        if (actual !== expected) wrong.push(`${url}: ${name} marks ${actual}, expected ${expected}`);
      }
      expect(wrong).toEqual([]);
    });
  }

  test('the breadcrumb ends at the page itself: not a link, and its title is the page title', () => {
    const wrong: string[] = [];
    for (const { url, doc } of built) {
      const crumbs = [...doc.querySelectorAll('[data-docs-breadcrumb] li')];
      const last = crumbs[crumbs.length - 1];
      const h1 = doc.querySelector('article h1')?.textContent.trim();
      if (!last || last.querySelector('a')) wrong.push(`${url}: the last breadcrumb is a link or missing`);
      else if (last.textContent.trim() !== h1) wrong.push(`${url}: last crumb "${last.textContent.trim()}" != h1 "${h1}"`);
      if (crumbs.length > 1) {
        const first = crumbs[0].querySelector('a');
        if (!first) wrong.push(`${url}: the first breadcrumb is not a link`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test('the breadcrumb carries a BreadcrumbList that mirrors it', () => {
    const wrong: string[] = [];
    for (const { url, doc } of built) {
      const raw = doc.querySelector('[data-docs-breadcrumb] script[type="application/ld+json"]')?.textContent;
      if (!raw) {
        wrong.push(`${url}: no JSON-LD`);
        continue;
      }
      const ld = JSON.parse(raw);
      const crumbs = [...doc.querySelectorAll('[data-docs-breadcrumb] li')];
      const names = ld.itemListElement.map((i: { name: string }) => i.name);
      if (ld['@type'] !== 'BreadcrumbList') wrong.push(`${url}: @type ${ld['@type']}`);
      if (names.length !== crumbs.length || names[names.length - 1] !== crumbs[crumbs.length - 1].textContent.trim()) {
        wrong.push(`${url}: JSON-LD ${JSON.stringify(names)} does not mirror the visible trail`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test('the sidebar lists every page of the locale exactly once', () => {
    const wrong: string[] = [];
    for (const { url, lang, doc } of built) {
      const hrefs = [...doc.querySelectorAll(`${SURFACES.sidebar} a[data-docs-link]`)].map(a => a.getAttribute('href'));
      const expected = englishSlugs.filter(s => !isHidden(s)).map(s => hrefFor(lang, s)).sort();
      if (JSON.stringify([...hrefs].sort()) !== JSON.stringify(expected)) wrong.push(`${url}: sidebar lists ${hrefs.length} links, expected ${expected.length}`);
    }
    expect(wrong).toEqual([]);
  });

  test('nested pages sit under their parent, and a group is open on the current branch only', () => {
    const wrong: string[] = [];
    for (const { url, lang, slug, doc } of built) {
      const sidebar = doc.querySelector(SURFACES.sidebar)!;
      for (const child of englishSlugs) {
        const parent = englishNav(child).parent;
        if (!parent || isHidden(child)) continue;
        const link = sidebar.querySelector(`a[href="${hrefFor(lang, child)}"]`);
        const group = link?.closest('details');
        const summaryLink = group?.querySelector('summary a');
        if (summaryLink?.getAttribute('href') !== hrefFor(lang, parent)) {
          wrong.push(`${url}: ${child} is not nested under ${parent}`);
          continue;
        }
        const current = expectedCurrentSlug(slug);
        const onBranch = current === parent || current === child || englishNav(current).parent === parent || ancestors(current).includes(parent);
        if (group!.hasAttribute('open') !== onBranch) {
          wrong.push(`${url}: group ${parent} is ${group!.hasAttribute('open') ? 'open' : 'closed'}, expected ${onBranch ? 'open' : 'closed'}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  test('prev/next form one chain that covers every listed page exactly once, in each locale', () => {
    for (const lang of LANGS) {
      const pages = built.filter(p => p.lang === lang);
      const next = new Map<string, string | undefined>();
      const prev = new Map<string, string | undefined>();
      for (const { url, doc } of pages) {
        next.set(url, doc.querySelector('[data-prev-next] a[rel="next"]')?.getAttribute('href') ?? undefined);
        prev.set(url, doc.querySelector('[data-prev-next] a[rel="prev"]')?.getAttribute('href') ?? undefined);
      }
      const starts = [...prev].filter(([, p]) => p === undefined).map(([u]) => u);
      expect({ lang, starts: starts.length }).toEqual({ lang, starts: 1 });

      const walked: string[] = [];
      for (let at: string | undefined = starts[0]; at !== undefined; at = next.get(at)) {
        expect(walked).not.toContain(at);
        walked.push(at);
        const following = next.get(at);
        if (following !== undefined) expect({ at, back: prev.get(following) }).toEqual({ at, back: at });
      }
      const listed = englishSlugs.filter(s => !isHidden(s)).map(s => hrefFor(lang, s)).sort();
      expect({ lang, walked: [...walked].sort() }).toEqual({ lang, walked: listed });
    }
  });

  test('prev/next names the section it crosses into, and only then', () => {
    const docker = built.find(p => p.url === '/docs/deploy/kubernetes')!;
    const next = docker.doc.querySelector('[data-prev-next] a[rel="next"]')!;
    expect(next.getAttribute('href')).toBe('/docs/deploy/coopcloud');
    expect(next.textContent).not.toContain('·');

    const lastSetup = built.find(p => p.url === '/docs/deploy/coopcloud')!;
    const crossing = lastSetup.doc.querySelector('[data-prev-next] a[rel="next"]')!;
    expect(crossing.getAttribute('href')).toBe('/docs/guides');
    expect(crossing.textContent).toContain('·');
  });

  test('a page with no translation is shown in English, says so, and marks the sidebar', () => {
    let fallbacks = 0;
    const wrong: string[] = [];
    for (const { url, lang, slug, doc } of built) {
      const translated = own.get(lang)!.has(slug);
      const article = doc.querySelector('article[data-docs-article]')!;
      const notice = doc.querySelector('[data-docs-untranslated]');
      const expectedNotice = (docsUi[lang] ?? docsUi[defaultLang]).untranslatedNotice;
      if (translated) {
        if (article.getAttribute('lang') !== lang) wrong.push(`${url}: article lang ${article.getAttribute('lang')}`);
        if (notice) wrong.push(`${url}: translated page shows the notice`);
      } else {
        fallbacks++;
        if (article.getAttribute('lang') !== defaultLang) wrong.push(`${url}: fallback article lang ${article.getAttribute('lang')}`);
        if (article.getAttribute('dir') !== 'ltr') wrong.push(`${url}: English fallback must be dir=ltr`);
        if (notice?.textContent.trim() !== expectedNotice) wrong.push(`${url}: notice is "${notice?.textContent.trim()}"`);
      }
      // the sidebar marks exactly the untranslated pages of the locale
      const marked = doc.querySelectorAll(`${SURFACES.sidebar} [data-untranslated-marker]`).length;
      const expectedMarks = englishSlugs.filter(s => !isHidden(s) && !own.get(lang)!.has(s)).length;
      if (marked !== expectedMarks) wrong.push(`${url}: ${marked} sidebar markers, expected ${expectedMarks}`);
      if (doc.documentElement.getAttribute('lang') !== lang) wrong.push(`${url}: <html lang>`);
      if (doc.documentElement.getAttribute('dir') !== languages[lang as keyof typeof languages].dir) wrong.push(`${url}: <html dir>`);
    }
    expect(wrong).toEqual([]);
    // not vacuous: the guides exist in English only, so every other locale falls back on them
    expect(fallbacks).toBeGreaterThanOrEqual(15 * (LANGS.length - 1));
  });

  test('the table of contents appears as a rail and as a collapsed details, never open by default', () => {
    const wrong: string[] = [];
    for (const { url, doc } of built) {
      const rail = doc.querySelector('[data-docs-surface="toc-rail"]');
      const inline = doc.querySelector('[data-docs-surface="toc-inline"]');
      if (!rail !== !inline) wrong.push(`${url}: rail and inline TOC must appear together`);
      if (inline?.hasAttribute('open')) wrong.push(`${url}: inline TOC is open by default`);
      if (rail && inline) {
        const a = [...rail.querySelectorAll('a')].map(x => x.getAttribute('href'));
        const b = [...inline.querySelectorAll('a')].map(x => x.getAttribute('href'));
        if (JSON.stringify(a) !== JSON.stringify(b)) wrong.push(`${url}: rail and inline TOC differ`);
        for (const href of a) if (!doc.getElementById(decodeURIComponent(href!.slice(1)))) wrong.push(`${url}: TOC link ${href} has no target`);
      }
    }
    expect(wrong).toEqual([]);
    expect(built.some(p => p.doc.querySelector('[data-docs-surface="toc-rail"]'))).toBe(true);
  });
});

describe('the one source of truth', () => {
  test('the docs layout and docs components carry no hand-written docs hrefs', () => {
    const files = [
      join(siteRoot, 'src', 'layouts', 'DocsLayout.astro'),
      ...mdFiles2(join(siteRoot, 'src', 'components', 'docs')),
    ];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      expect({ f, hrefs: text.match(/['"`]\/(?:docs|\$\{lang\}\/docs)\/[a-z]/g) }).toEqual({ f, hrefs: null });
    }
  });

  test('every English docs page declares its place in the tree', () => {
    for (const slug of englishSlugs.filter(s => s !== 'guides' && !s.startsWith('guides/'))) {
      expect({ slug, section: englishNav(slug)?.section }).toEqual({ slug, section: expect.any(String) });
    }
  });
});

function ancestors(slug: string): string[] {
  const out: string[] = [];
  for (let at = englishNav(slug).parent; at !== undefined; at = englishNav(at).parent) out.push(at);
  return out;
}

function mdFiles2(dir: string): string[] {
  return readdirSync(dir).map(f => join(dir, f));
}

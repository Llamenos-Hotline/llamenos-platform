/**
 * The docs navigation, derived from the content collections — the ONLY description of the docs tree.
 *
 * The sidebar, the small-viewport docs menu, the header's active section, breadcrumbs, prev/next and
 * the overview cards all read what `buildDocsTree` returns. A page enters the tree by carrying a
 * `nav` block in its `en` frontmatter (see content.config.ts); every other locale inherits that
 * block by slug. There is deliberately no fallback list: a page with no `nav` is a BUILD FAILURE
 * naming the page, the same instinct as changelog.astro throwing on zero releases, because a copy
 * kept "for safety" is the copy that silently diverges.
 *
 * This module imports nothing from Astro so `bun test` can drive it directly.
 */
import { type Lang, defaultLang, languages } from '../i18n/config';

export const NAV_SECTIONS = ['setup', 'guides', 'telephony', 'messaging', 'reference'] as const;
export type NavSection = (typeof NAV_SECTIONS)[number];

/** Which `common.docs` string names each section: headings stay in the i18n strings they come from. */
export const SECTION_HEADING = {
  setup: 'setupDeployment',
  guides: 'userGuides',
  telephony: 'voiceProviders',
  messaging: 'messagingChannels',
  reference: 'reference',
} as const satisfies Record<NavSection, string>;

export interface DocsNavMeta {
  section: NavSection;
  order: number;
  /** A shorter sidebar label. English only: other locales label a page with its own title. */
  label?: string;
  /** Locale-free slug of the parent page, e.g. `deploy/self-hosting`. */
  parent?: string;
  /** The page exists and is routable but is not listed; it highlights its nearest listed ancestor. */
  hidden?: boolean;
}

/** The slice of a collection entry the tree needs; `id` is `<lang>/<path>` (the root is `<lang>`). */
export interface DocsSource {
  id: string;
  data: { title: string; description?: string; nav?: DocsNavMeta };
}

export interface DocsNode {
  /** Locale-free slug: `index`, `deploy/docker`, `guides/getting-started`. */
  slug: string;
  href: string;
  /** What the sidebar and breadcrumbs call the page. */
  label: string;
  /** The page's own title (its h1). */
  title: string;
  description?: string;
  section: NavSection;
  parent?: string;
  hidden: boolean;
  /** False when this locale has no page of its own and the English one stands in. */
  translated: boolean;
  children: DocsNode[];
}

export interface DocsSection {
  id: NavSection;
  nodes: DocsNode[];
}

export interface DocsTree {
  lang: Lang;
  /** Listed pages only, in reading order. */
  sections: DocsSection[];
  /** Every page, hidden ones included, by slug. */
  pages: ReadonlyMap<string, DocsNode>;
}

export interface DocsPosition {
  /** The page being viewed. */
  page: DocsNode;
  /** The listed node that is highlighted: the page itself, or its nearest listed ancestor. */
  current: DocsNode;
  /** Every node on `current`'s parent chain, nearest first. */
  ancestors: DocsNode[];
  /** Root-to-page chain, for breadcrumbs. */
  trail: DocsNode[];
}

export interface ReadingStep {
  node: DocsNode;
  section: NavSection;
}

export const INDEX_SLUG = 'index';
export const GUIDES_SLUG = 'guides';

/** The Guides index is not a markdown entry; this is where it sits in the tree. */
export const GUIDES_INDEX_NAV: DocsNavMeta = { section: 'guides', order: 1 };

const isLang = (s: string): s is Lang => s in languages;

/** `en/deploy/docker` → `deploy/docker`; the locale root `en` → `index`. */
export function parseDocsId(id: string): { lang: Lang; slug: string } {
  const [first, ...rest] = id.split('/');
  if (!isLang(first)) throw new Error(`Docs entry "${id}" does not start with a locale`);
  const path = rest.join('/').replace(/(^|\/)index$/, '');
  return { lang: first, slug: path === '' ? INDEX_SLUG : path };
}

export function docsHref(slug: string, lang: Lang): string {
  const base = lang === defaultLang ? '/docs' : `/${lang}/docs`;
  return slug === INDEX_SLUG ? base : `${base}/${slug}`;
}

/** Guide collection entries become children of the Guides node; the index is one node per locale. */
export function guideSources(
  guides: ReadonlyArray<{ id: string; data: { title: string; description?: string; order: number } }>,
  indexTitle: (lang: Lang) => string,
): DocsSource[] {
  const index: DocsSource[] = (Object.keys(languages) as Lang[]).map(lang => ({
    id: `${lang}/${GUIDES_SLUG}`,
    data: { title: indexTitle(lang), nav: lang === defaultLang ? GUIDES_INDEX_NAV : undefined },
  }));
  const children: DocsSource[] = guides.map(g => {
    const { lang, slug } = parseDocsId(g.id);
    return {
      id: `${lang}/${GUIDES_SLUG}/${slug}`,
      data: {
        title: g.data.title,
        description: g.data.description,
        nav: { section: 'guides', order: g.data.order, parent: GUIDES_SLUG },
      },
    };
  });
  return [...index, ...children];
}

function groupSources(entries: readonly DocsSource[]) {
  const english = new Map<string, DocsSource>();
  const localized = new Map<Lang, Map<string, DocsSource>>();
  for (const entry of entries) {
    const { lang, slug } = parseDocsId(entry.id);
    const bucket = lang === defaultLang ? english : (localized.get(lang) ?? localized.set(lang, new Map()).get(lang)!);
    if (bucket.has(slug)) throw new Error(`Docs page "${slug}" is defined twice in ${lang}`);
    bucket.set(slug, entry);
  }
  for (const [lang, bucket] of localized) {
    for (const slug of bucket.keys()) {
      if (!english.has(slug)) {
        throw new Error(`Docs page "${slug}" exists in ${lang} but has no English page, so it can never be routed`);
      }
    }
  }
  return { english, localized };
}

export function buildDocsTree(entries: readonly DocsSource[], lang: Lang): DocsTree {
  const { english, localized } = groupSources(entries);
  const own = localized.get(lang);

  // 1. Every English page declares where it sits.
  const metas = new Map<string, DocsNavMeta>();
  for (const [slug, entry] of english) {
    if (!entry.data.nav) {
      throw new Error(`Docs page "${slug}" has no \`nav\` frontmatter, so it has no place in the docs tree`);
    }
    metas.set(slug, entry.data.nav);
  }

  // 2. Parents exist, sit in the same section and never loop.
  for (const [slug, meta] of metas) {
    if (meta.parent !== undefined && !metas.has(meta.parent)) {
      throw new Error(`Docs page "${slug}" names parent "${meta.parent}", which does not exist`);
    }
  }
  for (const [slug, meta] of metas) {
    if (meta.parent === undefined) continue;
    const parent = metas.get(meta.parent)!;
    if (parent.section !== meta.section) {
      throw new Error(
        `Docs page "${slug}" is in section "${meta.section}" but its parent "${meta.parent}" is in "${parent.section}"`,
      );
    }
    const seen = [slug];
    for (let at: string | undefined = meta.parent; at !== undefined; at = metas.get(at)!.parent) {
      if (seen.includes(at)) throw new Error(`Docs page "${slug}" is in a parent cycle: ${[...seen, at].join(' -> ')}`);
      seen.push(at);
    }
  }

  // 3. Siblings have distinct orders, so the sequence never depends on filesystem order.
  const siblings = new Map<string, Map<number, string>>();
  for (const [slug, meta] of metas) {
    const key = meta.parent !== undefined ? `parent:${meta.parent}` : `section:${meta.section}`;
    const orders = siblings.get(key) ?? siblings.set(key, new Map()).get(key)!;
    const clash = orders.get(meta.order);
    if (clash !== undefined) {
      throw new Error(`Docs pages "${clash}" and "${slug}" are siblings with the same order ${meta.order}`);
    }
    orders.set(meta.order, slug);
  }

  // 4. A hidden page resolves to a listed ancestor, and a listed page never hangs under a hidden one.
  for (const [slug, meta] of metas) {
    if (meta.hidden) {
      let at = meta.parent;
      while (at !== undefined && metas.get(at)!.hidden) at = metas.get(at)!.parent;
      if (at === undefined) throw new Error(`Hidden docs page "${slug}" has no listed ancestor to highlight`);
    } else if (meta.parent !== undefined && metas.get(meta.parent)!.hidden) {
      throw new Error(`Docs page "${slug}" is listed but its parent "${meta.parent}" is hidden`);
    }
  }

  // 5. Nodes, for this locale.
  const pages = new Map<string, DocsNode>();
  for (const [slug, entry] of english) {
    const meta = metas.get(slug)!;
    const translation = own?.get(slug);
    const shown = lang === defaultLang ? entry : (translation ?? entry);
    pages.set(slug, {
      slug,
      href: docsHref(slug, lang),
      label: shown.data.nav?.label ?? shown.data.title,
      title: shown.data.title,
      description: shown.data.description,
      section: meta.section,
      parent: meta.parent,
      hidden: meta.hidden === true,
      translated: lang === defaultLang || translation !== undefined,
      children: [],
    });
  }

  const byOrder = (a: DocsNode, b: DocsNode) => metas.get(a.slug)!.order - metas.get(b.slug)!.order;
  const roots = new Map<NavSection, DocsNode[]>(NAV_SECTIONS.map(s => [s, []]));
  for (const node of pages.values()) {
    if (node.parent !== undefined) pages.get(node.parent)!.children.push(node);
    else roots.get(node.section)!.push(node);
  }
  for (const node of pages.values()) node.children.sort(byOrder);

  const listed = (nodes: DocsNode[]) => nodes.filter(n => !n.hidden).sort(byOrder);
  const sections: DocsSection[] = [];
  for (const id of NAV_SECTIONS) {
    const nodes = listed(roots.get(id)!);
    if (nodes.length > 0) sections.push({ id, nodes });
  }
  // Hidden pages stay reachable through `pages` but never appear in a listing.
  for (const node of pages.values()) node.children = listed(node.children);

  return { lang, sections, pages };
}

/** Where a page sits: which listed node is current, which are its ancestors, and its breadcrumb trail. */
export function locatePage(tree: DocsTree, slug: string): DocsPosition {
  const page = tree.pages.get(slug);
  if (!page) throw new Error(`Docs page "${slug}" is not in the ${tree.lang} docs tree`);

  const chain: DocsNode[] = [];
  for (let at: DocsNode | undefined = page; at; at = at.parent !== undefined ? tree.pages.get(at.parent) : undefined) {
    chain.push(at);
  }
  const current = chain.find(n => !n.hidden)!;
  return {
    page,
    current,
    ancestors: chain.slice(chain.indexOf(current) + 1),
    trail: [...chain].reverse(),
  };
}

/** Depth-first, section by section: the order a reader moves through the docs. */
export function readingOrder(tree: DocsTree): ReadingStep[] {
  const steps: ReadingStep[] = [];
  const visit = (node: DocsNode) => {
    steps.push({ node, section: node.section });
    node.children.forEach(visit);
  };
  for (const section of tree.sections) section.nodes.forEach(visit);
  return steps;
}

export function adjacentPages(tree: DocsTree, slug: string): { prev?: ReadingStep; next?: ReadingStep } {
  const order = readingOrder(tree);
  const at = order.findIndex(s => s.node.slug === locatePage(tree, slug).current.slug);
  return { prev: order[at - 1], next: order[at + 1] };
}

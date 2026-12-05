/**
 * Everything the docs routes share: the tree for a locale, the static paths for it, and what a
 * slug resolves to. `pages/docs/[...slug].astro` and `pages/[lang]/docs/[...slug].astro` are two
 * thin wrappers around this; there is no per-page route file.
 */
import { type CollectionEntry, getCollection } from 'astro:content';
import { type Lang, defaultLang } from '../i18n/config';
import { common } from '../i18n/translations/common';
import { getTranslation } from '../i18n/utils';
import {
  type DocsPosition,
  type DocsSource,
  type DocsTree,
  GUIDES_SLUG,
  INDEX_SLUG,
  buildDocsTree,
  guideSources,
  locatePage,
} from './docs-nav';

type DocsEntry = CollectionEntry<'docs'>;
type GuideEntry = CollectionEntry<'guides'>;

let sources: Promise<DocsSource[]> | undefined;
const trees = new Map<Lang, Promise<DocsTree>>();

function loadSources(): Promise<DocsSource[]> {
  sources ??= Promise.all([getCollection('docs'), getCollection('guides')]).then(([docs, guides]) => [
    ...docs,
    ...guideSources(guides, lang => getTranslation(common, lang).docs.guides),
  ]);
  return sources;
}

export function getDocsTree(lang: Lang): Promise<DocsTree> {
  const cached = trees.get(lang);
  if (cached) return cached;
  const built = loadSources().then(all => buildDocsTree(all, lang));
  trees.set(lang, built);
  return built;
}

/** `/docs/[...slug]` params for English, `/[lang]/docs/[...slug]` params (plus `lang`) otherwise. */
export async function getDocsStaticPaths(lang: Lang) {
  const tree = await getDocsTree(lang);
  return [...tree.pages.keys()].map(slug => ({
    params: { ...(lang === defaultLang ? {} : { lang }), slug: slug === INDEX_SLUG ? undefined : slug },
    props: { slug },
  }));
}

export interface GuideView {
  slug: string;
  entry: GuideEntry;
  /** False when the locale has no copy of the guide and the English one stands in. */
  translated: boolean;
}

/** The guides visible in a locale: its own, with English standing in for any it lacks. */
export async function getGuides(lang: Lang): Promise<GuideView[]> {
  const all = await getCollection('guides');
  const bySlug = new Map<string, GuideView>();
  for (const entry of all) {
    const [entryLang, ...rest] = entry.id.split('/');
    if (entryLang !== defaultLang) continue;
    const slug = rest.join('/');
    bySlug.set(slug, { slug, entry, translated: lang === defaultLang });
  }
  if (lang !== defaultLang) {
    for (const entry of all) {
      const [entryLang, ...rest] = entry.id.split('/');
      if (entryLang === lang) bySlug.set(rest.join('/'), { slug: rest.join('/'), entry, translated: true });
    }
  }
  return [...bySlug.values()].sort((a, b) => a.entry.data.order - b.entry.data.order);
}

export type DocsPageData = {
  tree: DocsTree;
  position: DocsPosition;
  /** The locale the body is actually written in. */
  contentLang: Lang;
  translated: boolean;
} & (
  | { kind: 'overview'; entry: DocsEntry }
  | { kind: 'doc'; entry: DocsEntry }
  | { kind: 'guides'; guides: GuideView[] }
  | { kind: 'guide'; guide: GuideView; related: GuideView[] }
);

export async function resolveDocsPage(lang: Lang, slug: string): Promise<DocsPageData> {
  const tree = await getDocsTree(lang);
  const position = locatePage(tree, slug);
  const base = { tree, position };

  if (slug === GUIDES_SLUG) {
    return { ...base, kind: 'guides', guides: await getGuides(lang), contentLang: lang, translated: true };
  }

  if (slug.startsWith(`${GUIDES_SLUG}/`)) {
    const guides = await getGuides(lang);
    const guide = guides.find(g => `${GUIDES_SLUG}/${g.slug}` === slug);
    if (!guide) throw new Error(`Guide "${slug}" is in the docs tree but not in the guides collection`);
    const related = guides
      .filter(g => g.slug !== guide.slug)
      .map(g => {
        let score = 0;
        if (guide.entry.data.feature && g.entry.data.feature === guide.entry.data.feature) score += 3;
        score += g.entry.data.audience.filter(a => guide.entry.data.audience.includes(a)).length;
        score += g.entry.data.task.filter(tk => guide.entry.data.task.includes(tk)).length;
        return { guide: g, score };
      })
      .filter(r => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 4)
      .map(r => r.guide);
    return {
      ...base,
      kind: 'guide',
      guide,
      related,
      contentLang: guide.translated ? lang : defaultLang,
      translated: guide.translated,
    };
  }

  const id = slug === INDEX_SLUG ? lang : `${lang}/${slug}`;
  const englishId = slug === INDEX_SLUG ? defaultLang : `${defaultLang}/${slug}`;
  const docs = await getCollection('docs');
  const own = docs.find(d => d.id === id);
  const entry = own ?? docs.find(d => d.id === englishId);
  if (!entry) throw new Error(`Docs page "${slug}" has no entry in the docs collection`);
  return {
    ...base,
    kind: slug === INDEX_SLUG ? 'overview' : 'doc',
    entry,
    contentLang: own ? lang : defaultLang,
    translated: own !== undefined,
  };
}

import { describe, expect, test } from 'bun:test';
import {
  type DocsNavMeta,
  type DocsSource,
  adjacentPages,
  buildDocsTree,
  docsHref,
  guideSources,
  locatePage,
  parseDocsId,
  readingOrder,
} from './docs-nav';

const page = (id: string, title: string, nav?: DocsNavMeta): DocsSource => ({ id, data: { title, nav } });

/** A trimmed copy of the real tree: every shape the issue names (nesting, two sections, a hidden page). */
const fixture = (): DocsSource[] => [
  page('en', 'Documentation', { section: 'setup', order: 1, label: 'Overview' }),
  page('en/deploy', 'Getting Started', { section: 'setup', order: 2 }),
  page('en/deploy/self-hosting', 'Self-Hosting Overview', { section: 'setup', order: 3, label: 'Self-Hosting' }),
  page('en/deploy/docker', 'Deploy: Docker Compose', {
    section: 'setup',
    order: 1,
    label: 'Docker Compose',
    parent: 'deploy/self-hosting',
  }),
  page('en/deploy/kubernetes', 'Deploy: Kubernetes', { section: 'setup', order: 2, parent: 'deploy/self-hosting' }),
  page('en/deploy/providers', 'Telephony Providers', { section: 'telephony', order: 1 }),
  page('en/deploy/providers/twilio', 'Setup: Twilio', {
    section: 'telephony',
    order: 1,
    label: 'Twilio',
    parent: 'deploy/providers',
  }),
  page('en/deploy/providers/vonage', 'Setup: Vonage', { section: 'telephony', order: 2, parent: 'deploy/providers' }),
  page('en/deploy/providers/legacy', 'Legacy carrier', {
    section: 'telephony',
    order: 3,
    parent: 'deploy/providers',
    hidden: true,
  }),
  page('en/reference/troubleshooting', 'Troubleshooting', { section: 'reference', order: 1 }),
  page('uk', 'Документація'),
  page('uk/deploy/docker', 'Розгортання: Docker Compose'),
];

const withPage = (extra: DocsSource) => [...fixture(), extra];
const throwsNaming = (entries: DocsSource[], ...needles: string[]) => {
  let message = '';
  try {
    buildDocsTree(entries, 'en');
  } catch (e) {
    message = (e as Error).message;
  }
  expect(message).not.toBe('');
  for (const needle of needles) expect(message).toContain(needle);
};

const flags = (slug: string, lang: 'en' | 'uk' = 'en') => {
  const tree = buildDocsTree(fixture(), lang);
  const { current, ancestors } = locatePage(tree, slug);
  const currentSlugs: string[] = [];
  const ancestorSlugs: string[] = [];
  for (const { node } of readingOrder(tree)) {
    if (node.slug === current.slug) currentSlugs.push(node.slug);
    if (ancestors.some(a => a.slug === node.slug)) ancestorSlugs.push(node.slug);
  }
  return { currentSlugs, ancestorSlugs };
};

describe('active state is identity, never a URL prefix', () => {
  test('the docker page: only Docker is current, Self-Hosting is its ancestor, Overview and Getting Started are neither', () => {
    const { currentSlugs, ancestorSlugs } = flags('deploy/docker');
    expect(currentSlugs).toEqual(['deploy/docker']);
    expect(ancestorSlugs).toEqual(['deploy/self-hosting']);
  });

  test('index: only Overview is current and nothing is an ancestor', () => {
    const { currentSlugs, ancestorSlugs } = flags('index');
    expect(currentSlugs).toEqual(['index']);
    expect(ancestorSlugs).toEqual([]);
  });

  test('a provider page: only that provider is current, Telephony Providers is the ancestor', () => {
    const { currentSlugs, ancestorSlugs } = flags('deploy/providers/twilio');
    expect(currentSlugs).toEqual(['deploy/providers/twilio']);
    expect(ancestorSlugs).toEqual(['deploy/providers']);
  });

  test('the parent of a nested page is itself current on its own page, with no ancestor', () => {
    const { currentSlugs, ancestorSlugs } = flags('deploy/self-hosting');
    expect(currentSlugs).toEqual(['deploy/self-hosting']);
    expect(ancestorSlugs).toEqual([]);
  });

  test('a hidden page highlights its nearest listed ancestor; the breadcrumb still ends at the hidden page', () => {
    const tree = buildDocsTree(fixture(), 'en');
    const pos = locatePage(tree, 'deploy/providers/legacy');
    expect(pos.current.slug).toBe('deploy/providers');
    expect(pos.ancestors).toEqual([]);
    expect(pos.trail.map(n => n.slug)).toEqual(['deploy/providers', 'deploy/providers/legacy']);
    expect(pos.page.title).toBe('Legacy carrier');
  });

  test('a hidden page is routable but is never listed', () => {
    const tree = buildDocsTree(fixture(), 'en');
    expect(tree.pages.has('deploy/providers/legacy')).toBe(true);
    expect(readingOrder(tree).map(s => s.node.slug)).not.toContain('deploy/providers/legacy');
  });

  test('the same slug is current under a locale prefix and without one', () => {
    expect(flags('deploy/docker', 'uk')).toEqual(flags('deploy/docker', 'en'));
    expect(docsHref('deploy', 'en')).toBe('/docs/deploy');
    expect(docsHref('deploy', 'uk')).toBe('/uk/docs/deploy');
    expect(docsHref('index', 'uk')).toBe('/uk/docs');
  });
});

describe('tree shape', () => {
  test('sections follow the enum order and children sit under their parent by order', () => {
    const tree = buildDocsTree(fixture(), 'en');
    expect(tree.sections.map(s => s.id)).toEqual(['setup', 'telephony', 'reference']);
    const hosting = tree.pages.get('deploy/self-hosting')!;
    expect(hosting.children.map(c => c.slug)).toEqual(['deploy/docker', 'deploy/kubernetes']);
    expect(tree.sections[0].nodes.map(n => n.slug)).toEqual(['index', 'deploy', 'deploy/self-hosting']);
  });

  test('a label is the shorter nav label, falling back to the title', () => {
    const tree = buildDocsTree(fixture(), 'en');
    expect(tree.pages.get('deploy/docker')!.label).toBe('Docker Compose');
    expect(tree.pages.get('deploy/kubernetes')!.label).toBe('Deploy: Kubernetes');
    expect(tree.pages.get('deploy/docker')!.title).toBe('Deploy: Docker Compose');
  });

  test('a locale inherits nav by slug and labels a translated page with its own title', () => {
    const tree = buildDocsTree(fixture(), 'uk');
    const docker = tree.pages.get('deploy/docker')!;
    expect(docker.translated).toBe(true);
    expect(docker.label).toBe('Розгортання: Docker Compose');
    expect(docker.href).toBe('/uk/docs/deploy/docker');
    expect(docker.section).toBe('setup');
    expect(tree.pages.get('deploy/self-hosting')!.children.map(c => c.slug)).toEqual([
      'deploy/docker',
      'deploy/kubernetes',
    ]);
  });

  test('an untranslated page falls back to the English text and says so', () => {
    const tree = buildDocsTree(fixture(), 'uk');
    const k8s = tree.pages.get('deploy/kubernetes')!;
    expect(k8s.translated).toBe(false);
    expect(k8s.title).toBe('Deploy: Kubernetes');
    expect(k8s.href).toBe('/uk/docs/deploy/kubernetes');
    expect(buildDocsTree(fixture(), 'en').pages.get('deploy/kubernetes')!.translated).toBe(true);
  });
});

describe('prev/next', () => {
  test('is depth-first, section by section, and names the section it crosses into', () => {
    const tree = buildDocsTree(fixture(), 'en');
    expect(readingOrder(tree).map(s => s.node.slug)).toEqual([
      'index',
      'deploy',
      'deploy/self-hosting',
      'deploy/docker',
      'deploy/kubernetes',
      'deploy/providers',
      'deploy/providers/twilio',
      'deploy/providers/vonage',
      'reference/troubleshooting',
    ]);
    const { prev, next } = adjacentPages(tree, 'deploy/kubernetes');
    expect(prev?.node.slug).toBe('deploy/docker');
    expect(next?.node.slug).toBe('deploy/providers');
    expect(next?.section).toBe('telephony');
  });

  test('the first and last page have one neighbour each', () => {
    const tree = buildDocsTree(fixture(), 'en');
    expect(adjacentPages(tree, 'index').prev).toBeUndefined();
    expect(adjacentPages(tree, 'reference/troubleshooting').next).toBeUndefined();
  });

  test('a hidden page is positioned at its listed ancestor', () => {
    const tree = buildDocsTree(fixture(), 'en');
    expect(adjacentPages(tree, 'deploy/providers/legacy').next?.node.slug).toBe('deploy/providers/twilio');
  });
});

describe('the Guides node', () => {
  const guides = [
    { id: 'en/getting-started', data: { title: 'Getting Started', description: 'd', order: 1 } },
    { id: 'en/voicemail', data: { title: 'Voicemail', description: 'd', order: 2 } },
  ];

  test('appears with its collection entries as children, and falls back per locale', () => {
    const entries = [
      ...fixture(),
      ...guideSources(guides, lang => (lang === 'uk' ? 'Посібники' : 'Guides')),
    ];
    const en = buildDocsTree(entries, 'en');
    expect(en.pages.get('guides')!.children.map(c => c.slug)).toEqual(['guides/getting-started', 'guides/voicemail']);
    expect(en.pages.get('guides/voicemail')!.href).toBe('/docs/guides/voicemail');
    const uk = buildDocsTree(entries, 'uk');
    expect(uk.pages.get('guides')!.label).toBe('Посібники');
    expect(uk.pages.get('guides')!.translated).toBe(true);
    expect(uk.pages.get('guides/voicemail')!.translated).toBe(false);
    expect(locatePage(uk, 'guides/voicemail').ancestors.map(a => a.slug)).toEqual(['guides']);
  });
});

describe('the build fails, naming the page', () => {
  test('a parent that does not exist', () => {
    throwsNaming(
      withPage(page('en/orphan', 'Orphan', { section: 'setup', order: 9, parent: 'deploy/nowhere' })),
      'orphan',
      'deploy/nowhere',
    );
  });

  test('a parent cycle', () => {
    throwsNaming(
      [
        ...fixture(),
        page('en/loop-a', 'A', { section: 'reference', order: 5, parent: 'loop-b' }),
        page('en/loop-b', 'B', { section: 'reference', order: 6, parent: 'loop-a' }),
      ],
      'cycle',
      'loop-a',
    );
  });

  test('a page that is its own parent', () => {
    throwsNaming(withPage(page('en/self', 'Self', { section: 'reference', order: 7, parent: 'self' })), 'self', 'cycle');
  });

  test('two siblings with the same order', () => {
    throwsNaming(
      withPage(page('en/deploy/podman', 'Podman', { section: 'setup', order: 2, parent: 'deploy/self-hosting' })),
      'deploy/podman',
      'deploy/kubernetes',
      'same order',
    );
  });

  test('two top-level pages of one section with the same order', () => {
    throwsNaming(withPage(page('en/mobile-guide', 'Mobile', { section: 'reference', order: 1 })), 'mobile-guide');
  });

  test('an English page with no nav', () => {
    throwsNaming(withPage(page('en/forgotten', 'Forgotten')), 'forgotten', 'nav');
  });

  test('a child in a different section than its parent', () => {
    throwsNaming(
      withPage(page('en/deploy/odd', 'Odd', { section: 'messaging', order: 1, parent: 'deploy/providers' })),
      'deploy/odd',
      'deploy/providers',
    );
  });

  test('a translation with no English page', () => {
    throwsNaming(withPage(page('uk/deploy/typo', 'Опечатка')), 'deploy/typo', 'uk');
  });

  test('a hidden page with no listed ancestor', () => {
    throwsNaming(withPage(page('en/lost', 'Lost', { section: 'setup', order: 8, hidden: true })), 'lost');
  });

  test('a listed page under a hidden parent', () => {
    throwsNaming(
      withPage(page('en/deploy/providers/deeper', 'Deeper', { section: 'telephony', order: 4, parent: 'deploy/providers/legacy' })),
      'deeper',
      'deploy/providers/legacy',
    );
  });

  test('a page defined twice', () => {
    throwsNaming(withPage(page('en/deploy/index', 'Again', { section: 'setup', order: 40 })), 'deploy');
  });
});

describe('parseDocsId', () => {
  test('strips the locale; the root and index files are `index`', () => {
    expect(parseDocsId('en')).toEqual({ lang: 'en', slug: 'index' });
    expect(parseDocsId('uk/deploy/docker')).toEqual({ lang: 'uk', slug: 'deploy/docker' });
    expect(parseDocsId('ar/deploy/providers/index')).toEqual({ lang: 'ar', slug: 'deploy/providers' });
    expect(() => parseDocsId('xx/deploy')).toThrow('xx/deploy');
  });
});

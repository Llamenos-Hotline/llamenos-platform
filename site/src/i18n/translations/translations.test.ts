import { describe, expect, test } from 'bun:test';
import { locales } from '../config';
import { common } from './common';
import { docsUi } from './docs-ui';
import { download } from './download';
import { home } from './home';

/**
 * The tables are typed `Record<string, Shape>`, so TypeScript checks each entry's shape against
 * `Shape` — but the root `bun run typecheck` does not include `site/`, and nothing else compiles
 * these files before they are rendered. A key deleted from one locale (#3455: four English footer
 * links) therefore reached the page as `undefined`. This pins the same invariant at run time: a
 * language that has an entry in a table has exactly the English key tree, and no empty text. A
 * language with NO entry is allowed — `getTranslation` serves the whole English entry for it.
 */
const TABLES = { common, docsUi, download, home } as const;

/** Dotted path of every leaf. An array is one leaf: its length is content (how many feature sections a language has written up), not shape. */
function leaves(value: unknown, prefix = ''): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) {
      for (const [path, leaf] of leaves(child, prefix ? `${prefix}.${key}` : key)) out.set(path, leaf);
    }
  } else {
    out.set(prefix, value);
  }
  return out;
}

describe.each(Object.entries(TABLES))('translations/%s', (_name, table: Record<string, unknown>) => {
  const english = leaves(table.en);

  test('English is present and non-empty', () => {
    expect(english.size).toBeGreaterThan(0);
  });

  test.each(locales)('%s has exactly the English keys, each with text', lang => {
    const entry = table[lang];
    if (entry === undefined) return; // served wholesale from English
    const own = leaves(entry);
    const missing = [...english.keys()].filter(k => !own.has(k));
    const extra = [...own.keys()].filter(k => !english.has(k));
    expect({ missing, extra }).toEqual({ missing: [], extra: [] });
    const blank = [...own].filter(([, v]) => typeof v === 'string' && v.trim() === '').map(([k]) => k);
    expect(blank).toEqual([]);
  });
});

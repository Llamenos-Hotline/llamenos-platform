import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The published privacy policy and data-deletion page must not make a claim
 * the code contradicts (#2189). Each phrase below was one such claim; a
 * volunteer who relied on it would have been misled about who can read what.
 * They apply to every locale copy, so a translation cannot reintroduce one.
 */
const PAGES_DIR = join(import.meta.dir, '..', 'content', 'pages');
const LEGAL = ['privacy.md', 'data-deletion.md'] as const;

const locales = readdirSync(PAGES_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);

function read(locale: string, file: string): string | null {
  const path = join(PAGES_DIR, locale, file);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

/** Claims the code contradicts, matched case-insensitively with whitespace collapsed. */
const CONTRADICTED: Array<[RegExp, string]> = [
  [/browser-generated/i, 'transcripts are produced on the server, not in the browser'],
  [/not stored after delivery/i, 'broadcast content is stored in readable form'],
  [/does not store broadcast message content/i, 'broadcast content is stored in readable form'],
  [/anonymi[sz]ed hash/i, 'erased audit identifiers become the literal text [erased]'],
  [/export a copy of your data/i, 'no data export exists'],
  [/immediately removes your account/i, 'self-service erasure waits out a delay'],
  [/re-encrypted for remaining authorized readers/i, 'nothing is re-encrypted on erasure'],
  [/database never contains a readable subscriber list/i, 'subscriber numbers are sealed with a key the server holds'],
  [/does not collect location data/i, 'events carry a plaintext approximate location'],
  [/removed when you log out or uninstall/i, 'logout and uninstall do not remove the push token'],
  [/ciphertext deleted from server/i, 'notes and reports are kept on erasure'],
];

describe('legal pages make no contradicted claim', () => {
  for (const locale of locales) {
    for (const file of LEGAL) {
      const text = read(locale, file);
      if (text === null) continue;
      const flat = text.replace(/\s+/g, ' ');
      for (const [pattern, why] of CONTRADICTED) {
        test(`${locale}/${file} does not say ${pattern} (${why})`, () => {
          expect(flat).not.toMatch(pattern);
        });
      }
    }
  }
});

describe('the English pages are authoritative and say what the code does', () => {
  const privacy = (read('en', 'privacy.md') ?? '').replace(/\s+/g, ' ');
  const deletion = (read('en', 'data-deletion.md') ?? '').replace(/\s+/g, ' ');

  test('both English pages exist', () => {
    expect(privacy.length).toBeGreaterThan(0);
    expect(deletion.length).toBeGreaterThan(0);
  });

  test('says call recordings and transcripts are readable by the server', () => {
    expect(privacy).toMatch(/recordings and transcripts are currently readable by the server/i);
  });

  test('discloses the stored name and personal phone number', () => {
    expect(privacy).toMatch(/name and personal phone number/i);
  });

  test('effective dates are newer than the pages they replaced', () => {
    const effective = privacy.match(/Effective date: (\w+ \d+, \d{4})/)?.[1];
    const updated = deletion.match(/Last updated: (\w+ \d+, \d{4})/)?.[1];
    expect(effective).toBeDefined();
    expect(updated).toBeDefined();
    expect(Date.parse(`${effective} UTC`)).toBeGreaterThan(Date.parse('May 18, 2026 UTC'));
    expect(Date.parse(`${updated} UTC`)).toBeGreaterThan(Date.parse('May 4, 2026 UTC'));
  });

  test('the security, support and features pages do not repeat the on-device transcription claim', () => {
    for (const file of ['security.md', 'support.md', 'features.md']) {
      const text = (read('en', file) ?? '').replace(/\s+/g, ' ');
      expect(text).not.toMatch(/audio never (leaves your device|reaches the server)/i);
      expect(text).not.toMatch(/client-side whisper/i);
    }
  });
});

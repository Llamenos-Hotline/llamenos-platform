/**
 * The docs navigation in a real browser, over the built site, at the four widths the layout
 * switches on (360 phone, 768 tablet, 1024 = `lg`, 1440 = past `xl`) in a left-to-right locale and
 * two right-to-left ones.
 *
 *   bun run build && bun run test:built
 *
 * `DOCS_SCREENSHOTS=<dir>` also writes full-page screenshots of the docker and a provider page at
 * 360 and 1440 px in `en` and `ar` — the images attached to the pull request.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { type Browser, type Page, chromium } from 'playwright-core';
import { requireDist, serveDist } from './dist';

const WIDTHS = [360, 768, 1024, 1440] as const;
const LANGS = ['en', 'ar', 'fa'] as const;
const PAGES = ['deploy/docker', 'deploy/providers/twilio'] as const;
const LG = 1024;
const XL = 1280;
const MD = 768;

const urlFor = (lang: string, slug: string) => `${lang === 'en' ? '' : `/${lang}`}/docs/${slug}`;

let server: ReturnType<typeof serveDist>;
let browser: Browser;

beforeAll(async () => {
  await requireDist();
  server = serveDist();
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

async function open(lang: string, slug: string, width: number): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  await page.goto(`http://127.0.0.1:${server.port}${urlFor(lang, slug)}`, { waitUntil: 'load' });
  return page;
}

const display = (page: Page, selector: string) =>
  page.$eval(selector, el => getComputedStyle(el).display);

/** True when the element's box lies inside the viewport and, if given, inside its scroll container. */
async function visibleWithin(page: Page, selector: string, containerSelector?: string): Promise<boolean> {
  return page.$eval(
    selector,
    (el, container) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      if (r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth) return false;
      const box = container ? el.closest(container)?.getBoundingClientRect() : undefined;
      return container ? !!box && r.top >= box.top - 1 && r.bottom <= box.bottom + 1 : true;
    },
    containerSelector,
  );
}

for (const lang of LANGS) {
  for (const slug of PAGES) {
    for (const width of WIDTHS) {
      describe(`${lang} /${slug} at ${width}px`, () => {
        test('the page never scrolls sideways', async () => {
          const page = await open(lang, slug, width);
          try {
            const overflow = await page.evaluate(() => ({
              doc: document.documentElement.scrollWidth - window.innerWidth,
              body: document.body.scrollWidth - window.innerWidth,
            }));
            expect(overflow.doc).toBeLessThanOrEqual(0);
            expect(overflow.body).toBeLessThanOrEqual(0);
          } finally {
            await page.close();
          }
        }, 60_000);

        test('only the surfaces meant for this width are displayed, so assistive tech meets one docs nav', async () => {
          const page = await open(lang, slug, width);
          try {
            const shown = {
              sidebar: width >= LG,
              'docs-menu': width < LG,
              'toc-rail': width >= XL,
              'toc-inline': width < XL,
            };
            for (const [surface, expected] of Object.entries(shown)) {
              expect({ surface, display: (await display(page, `[data-docs-surface="${surface}"]`)) !== 'none' }).toEqual({
                surface,
                display: expected,
              });
            }
            expect(await display(page, '[data-nav-surface="header-desktop"]') !== 'none').toBe(width >= MD);
            expect(await display(page, '[data-nav-surface="header-mobile"]') !== 'none').toBe(width < MD);
          } finally {
            await page.close();
          }
        }, 60_000);

        if (width >= LG) {
          test('the current sidebar item is visible', async () => {
            const page = await open(lang, slug, width);
            try {
              const current = '[data-docs-surface="sidebar"] [aria-current="page"]';
              expect(await page.$$eval(current, els => els.length)).toBe(1);
              expect(await visibleWithin(page, current, '[data-docs-scroll]')).toBe(true);
              expect(await page.$eval(current, el => el.getAttribute('href'))).toBe(urlFor(lang, slug));
            } finally {
              await page.close();
            }
          }, 60_000);
        } else {
          test('the docs menu is reachable by keyboard, opens and closes, and shows the current item', async () => {
            const page = await open(lang, slug, width);
            try {
              const summary = '[data-docs-menu] summary';
              const isOpen = () => page.$eval('[data-docs-menu]', el => (el as HTMLDetailsElement).open);
              const title = await page.$eval('article h1', el => el.textContent!.trim());

              // collapsed by default, and the bar shows the page you are on
              expect(await isOpen()).toBe(false);
              expect(await page.$eval(summary, el => el.textContent)).toContain(title);

              // reach the summary with Tab alone
              let reached = false;
              for (let i = 0; i < 60 && !reached; i++) {
                await page.keyboard.press('Tab');
                reached = await page.evaluate(() => document.activeElement?.matches('[data-docs-menu] summary') === true);
              }
              expect(reached).toBe(true);

              await page.keyboard.press('Enter');
              expect(await isOpen()).toBe(true);
              const current = '[data-docs-menu] [aria-current="page"]';
              expect(await page.$$eval(current, els => els.length)).toBe(1);
              expect(await visibleWithin(page, current, '[data-docs-scroll]')).toBe(true);

              await page.keyboard.press('Enter');
              expect(await isOpen()).toBe(false);
              await page.keyboard.press('Space');
              expect(await isOpen()).toBe(true);
              await page.keyboard.press('Escape');
              expect(await isOpen()).toBe(false);
              expect(await page.evaluate(() => document.activeElement?.matches('[data-docs-menu] summary'))).toBe(true);

              // the open menu never covers the content: it pushes it down, in the flow
              await page.keyboard.press('Enter');
              const menuBottom = await page.$eval('[data-docs-menu]', el => el.getBoundingClientRect().bottom);
              const articleTop = await page.$eval('article', el => el.getBoundingClientRect().top);
              expect(articleTop).toBeGreaterThanOrEqual(menuBottom - 1);
            } finally {
              await page.close();
            }
          }, 60_000);
        }
      });
    }
  }
}

describe('the table of contents', () => {
  test('is a plain list of links without JavaScript, and marks the heading being read with it', async () => {
    const page = await open('en', 'deploy/docker', 1440);
    try {
      const links = await page.$$eval('[data-docs-surface="toc-rail"] a', els => els.map(a => a.getAttribute('href')));
      expect(links.length).toBeGreaterThan(2);
      const target = links[links.length - 1]!.slice(1);
      await page.evaluate(id => document.getElementById(id)!.scrollIntoView(), target);
      await page.waitForFunction(
        id => document.querySelector(`[data-docs-surface="toc-rail"] a[href="#${id}"]`)?.getAttribute('aria-current') === 'location',
        target,
      );
      expect(await page.$$eval('[data-docs-surface="toc-rail"] [aria-current]', els => els.length)).toBe(1);
    } finally {
      await page.close();
    }
  }, 60_000);

  test('below xl it is a collapsed details under the title', async () => {
    const page = await open('en', 'deploy/docker', 768);
    try {
      expect(await page.$eval('[data-docs-surface="toc-inline"]', el => (el as HTMLDetailsElement).open)).toBe(false);
      const order = await page.$eval('article', el =>
        [...el.children].map(c => (c.matches('h1') ? 'h1' : c.matches('[data-docs-surface="toc-inline"]') ? 'toc' : '')),
      );
      expect(order.indexOf('toc')).toBe(order.indexOf('h1') + 1);
    } finally {
      await page.close();
    }
  }, 60_000);
});

describe('screenshots', () => {
  const dir = process.env.DOCS_SCREENSHOTS;
  test.skipIf(!dir)('are written for the pull request', async () => {
    await mkdir(dir!, { recursive: true });
    for (const lang of ['en', 'ar'] as const) {
      for (const [name, slug] of [['docker', 'deploy/docker'], ['provider', 'deploy/providers/twilio']] as const) {
        for (const width of [360, 1440] as const) {
          const page = await open(lang, slug, width);
          try {
            await page.screenshot({ path: join(dir!, `${name}-${lang}-${width}.png`) });
            if (width < LG) {
              await page.click('[data-docs-menu] summary');
              await page.screenshot({ path: join(dir!, `${name}-${lang}-${width}-menu-open.png`) });
            }
          } finally {
            await page.close();
          }
        }
      }
    }
  }, 120_000);
});

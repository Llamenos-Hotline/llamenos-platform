/**
 * Read the app's own Prometheus exposition, the way the scraper does.
 *
 * Tests that assert a counter assert on THIS (the published series), never on a
 * spy on `incCounter` or a logger: a recorder that is called but publishes under
 * a different name or label set is exactly the defect they exist to catch.
 */
import { expect } from 'vitest'
import metricsRoutes from '@worker/routes/metrics'

const TOKEN = 'scrape-token'

/** The raw text body of `GET /api/metrics/prometheus`. */
export async function scrapeText(): Promise<string> {
  const res = await metricsRoutes.request(
    '/prometheus',
    { headers: { Authorization: `Bearer ${TOKEN}` } },
    { METRICS_SCRAPE_TOKEN: TOKEN },
  )
  expect(res.status).toBe(200)
  return res.text()
}

/** `series key (name{labels}) -> value`, for every sample line. */
export function parseSeries(text: string): Map<string, number> {
  const out = new Map<string, number>()
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue
    const at = line.lastIndexOf(' ')
    out.set(line.slice(0, at), Number(line.slice(at + 1)))
  }
  return out
}

/** `series -> value` for one metric family (all its label sets). */
export async function scrapeFamily(name: string): Promise<Map<string, number>> {
  const all = parseSeries(await scrapeText())
  return new Map([...all].filter(([key]) => key === name || key.startsWith(`${name}{`)))
}

/** One series' value (NaN when it is not published at all). */
export async function scrapeValue(name: string, labels = ''): Promise<number> {
  return (await scrapeFamily(name)).get(`${name}${labels}`) ?? NaN
}

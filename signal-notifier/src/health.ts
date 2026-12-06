import { Hono } from 'hono'

/**
 * Unauthenticated liveness-with-database probe. The failure body is a bare
 * `{ ok: false }`: a database driver's message can carry the connection string,
 * host and user, and this route answers anyone who can reach the port (#2138).
 * The reason goes to the server log only.
 */
export function buildHealthRoute(probe: () => Promise<unknown>): Hono {
  const app = new Hono()
  app.get('/health', async (c) => {
    try {
      await probe()
      return c.json({ ok: true })
    } catch (err) {
      console.error('[signal-notifier] health probe failed:', err instanceof Error ? err.name : 'error')
      return c.json({ ok: false }, 503)
    }
  })
  return app
}

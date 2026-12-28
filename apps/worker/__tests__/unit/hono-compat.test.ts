/**
 * Unit tests for apps/worker/lib/hono-compat.ts
 *
 * backgroundTask: the waitUntil path and the Bun fallback. A task that rejects is
 * logged at error level and counted on BOTH, because the request has already been
 * answered and nothing else will ever report it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Context } from 'hono'
import '@worker/__tests__/mocks/llamenos-crypto-ffi'
import { scrapeValue } from '../helpers/metrics-scrape'

const logged = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock('@worker/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@worker/lib/logger')>()
  return {
    ...actual,
    createLogger: (ns: string) => (ns === 'background-task' ? { ...actual.createLogger(ns), error: logged.error } : actual.createLogger(ns)),
  }
})

import { backgroundTask } from '@worker/lib/hono-compat'

const FAILURES = 'llamenos_background_task_failures_total'

const noExecutionContext = {
  get executionCtx(): never {
    throw new Error('No execution context')
  },
} as unknown as Context

describe('backgroundTask', () => {
  beforeEach(() => logged.error.mockClear())

  it('calls waitUntil when executionCtx is available', () => {
    const waitUntil = vi.fn()
    backgroundTask({ executionCtx: { waitUntil } } as unknown as Context, Promise.resolve('done'))
    expect(waitUntil).toHaveBeenCalledTimes(1)
    expect(waitUntil.mock.calls[0][0]).toBeInstanceOf(Promise)
  })

  it('does not throw when there is no execution context', () => {
    expect(() => backgroundTask(noExecutionContext, Promise.resolve('done'))).not.toThrow()
  })

  it('a successful task is neither logged nor counted', async () => {
    const before = await scrapeValue(FAILURES)
    backgroundTask(noExecutionContext, Promise.resolve('done'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(logged.error).not.toHaveBeenCalled()
    expect(await scrapeValue(FAILURES)).toBe(before)
  })

  it('a rejected task on the Bun path is logged at error level and counted', async () => {
    const before = await scrapeValue(FAILURES)
    expect(before).toBe(0) // published from boot, so the first failure is visible to increase()

    backgroundTask(noExecutionContext, Promise.reject(new Error('ring task blew up')))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(logged.error).toHaveBeenCalledTimes(1)
    expect(logged.error.mock.calls[0][0]).toBe('Background task failed')
    expect(logged.error.mock.calls[0][1]).toMatchObject({ errorName: 'Error', errorMessage: 'ring task blew up' })
    expect(await scrapeValue(FAILURES)).toBe(before + 1)
  })

  it('a rejected task is counted on the waitUntil path too, and the promise handed over does not reject', async () => {
    const before = await scrapeValue(FAILURES)
    const waitUntil = vi.fn()
    backgroundTask({ executionCtx: { waitUntil } } as unknown as Context, Promise.reject(new Error('voicemail failed')))

    await expect(waitUntil.mock.calls[0][0]).resolves.toBeUndefined()
    expect(logged.error).toHaveBeenCalledTimes(1)
    expect(await scrapeValue(FAILURES)).toBe(before + 1)
  })

  it('never logs the query parameters a database error carries', async () => {
    backgroundTask(
      noExecutionContext,
      Promise.reject(new Error('Failed query: insert into voicemails values ($1)\nparams: sealed-call-content,+15551234567')),
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    const logLine = JSON.stringify(logged.error.mock.calls)
    expect(logLine).toContain('Failed query')
    expect(logLine).not.toContain('sealed-call-content')
    expect(logLine).not.toContain('+15551234567')
  })
})

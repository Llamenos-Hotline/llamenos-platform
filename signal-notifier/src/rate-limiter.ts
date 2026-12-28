/** Bucket count above which new keys share one bucket (see `RateLimiter`). */
export const DEFAULT_MAX_KEYS = 10_000

/** Shared bucket for keys that arrive once the store is full. */
const OVERFLOW_KEY = '\0overflow'

/** At most one full sweep of expired keys per this interval, so a full store is not O(n) per request. */
const SWEEP_INTERVAL_MS = 1_000

/**
 * Simple in-memory sliding window rate limiter.
 * Each key (e.g., IP or endpoint) gets a window of timestamps.
 *
 * The store is bounded independently of what keys callers present (#3555): at
 * `maxKeys` live buckets, expired ones are swept, and if the store is still full a
 * new key shares one overflow bucket. A flood of distinct keys therefore cannot grow
 * memory, and cannot buy a fresh allowance — it can only exhaust the shared bucket.
 */
export class RateLimiter {
  private windows = new Map<string, number[]>()
  private readonly maxRequests: number
  private readonly windowMs: number
  private readonly maxKeys: number
  private lastSweep = 0

  constructor(maxRequests: number, windowMs: number, maxKeys: number = DEFAULT_MAX_KEYS) {
    this.maxRequests = maxRequests
    this.windowMs = windowMs
    this.maxKeys = maxKeys
  }

  /**
   * Returns true if the request is allowed, false if rate-limited.
   *
   * Keys whose entire window has expired are evicted from the map to prevent
   * unbounded memory growth when many unique IPs are seen (e.g. IPv6 churn).
   */
  check(key: string): boolean {
    const now = Date.now()
    const cutoff = now - this.windowMs

    if (!this.windows.has(key) && this.windows.size >= this.maxKeys) {
      this.sweep(now, cutoff)
      if (this.windows.size >= this.maxKeys) key = OVERFLOW_KEY
    }

    const existing = this.windows.get(key) ?? []

    // Trim expired entries
    let start = 0
    while (start < existing.length && existing[start] < cutoff) {
      start++
    }
    const active = start === 0 ? existing : existing.slice(start)

    // Persist trimmed state to map (evict if empty, update if trimmed).
    // This reclaims memory from expired entries even on denial, and prevents
    // unbounded map growth under many unique IPs (e.g. IPv6 churn).
    if (active.length === 0) {
      this.windows.delete(key)
    } else if (start > 0) {
      this.windows.set(key, active)
    }

    if (active.length >= this.maxRequests) {
      return false
    }

    active.push(now)
    this.windows.set(key, active)
    return true
  }

  private sweep(now: number, cutoff: number): void {
    if (now - this.lastSweep < SWEEP_INTERVAL_MS) return
    this.lastSweep = now
    for (const [key, stamps] of this.windows) {
      if (stamps[stamps.length - 1] < cutoff) this.windows.delete(key)
    }
  }

  reset(key: string): void {
    this.windows.delete(key)
  }

  resetAll(): void {
    this.windows.clear()
  }
}

import { describe, it, expect, vi } from 'vitest'
import { runPeriodicCleanup } from '../../lib/periodic-cleanup-worker'
import type { IdentityService } from '../../services/identity'
import type { SealedFilesService } from '@worker/services/sealed-files'
import type { TtlCleanupService } from '../../services/ttl-cleanup'
import type { RateLimitService } from '../../services/rate-limits'

function setup() {
  const identityService = {
    cleanup: vi.fn(async () => ({
      expiredSessions: 1,
      expiredChallenges: 2,
      expiredProvisionRooms: 3,
      expiredInvites: 4,
      expiredAuthNonces: 5,
    })),
  }
  const ttlCleanupService = {
    runCleanup: vi.fn(async () => ({
      captchaChallengesDeleted: 1,
      rateLimitEntriesDeleted: 2,
      expiredSessionsDeleted: 0,
      provisionRoomsDeleted: 0,
      expiredInvitesCleaned: 0,
      webauthnChallengesDeleted: 0,
      staleFileUploadsDeleted: 0,
      completedBlastQueuesDeleted: 0,
      lastCleanupAt: new Date().toISOString(),
    })),
  }
  const rateLimitService = {
    clearExpiredApiRateLimits: vi.fn(async () => undefined),
  }
  const sealedFilesService = {
    collect: vi.fn(async () => ({ stale: 0, resumed: 0, orphaned: 0 })),
  }
  const userNotifications = {
    retryUnregistrations: vi.fn(async () => ({ unregistered: 0, failed: 0 })),
  }
  return {
    userNotifications,
    identityService,
    ttlCleanupService,
    rateLimitService,
    sealedFilesService,
    opts: {
      userNotifications,
      sealedFilesService: sealedFilesService as unknown as SealedFilesService,
      identityService: identityService as unknown as IdentityService,
      ttlCleanupService: ttlCleanupService as unknown as TtlCleanupService,
      rateLimitService: rateLimitService as unknown as RateLimitService,
    },
  }
}

describe('runPeriodicCleanup', () => {
  it('runs identity cleanup, settings cleanup, and the API rate-limit purge', async () => {
    const { opts, identityService, ttlCleanupService, rateLimitService } = setup()

    await runPeriodicCleanup(opts)

    expect(identityService.cleanup).toHaveBeenCalledTimes(1)
    expect(ttlCleanupService.runCleanup).toHaveBeenCalledTimes(1)
    expect(rateLimitService.clearExpiredApiRateLimits).toHaveBeenCalledTimes(1)
  })

  it('collects stale file uploads, and a failing collection does not skip the rate-limit purge', async () => {
    const { opts, sealedFilesService, rateLimitService } = setup()
    await runPeriodicCleanup(opts)
    expect(sealedFilesService.collect).toHaveBeenCalledTimes(1)

    sealedFilesService.collect.mockRejectedValueOnce(new Error('bucket down'))
    await expect(runPeriodicCleanup(opts)).resolves.toBeUndefined()
    expect(rateLimitService.clearExpiredApiRateLimits).toHaveBeenCalledTimes(2)
  })

  it('retries Signal contact unregistrations, and a failing pass does not skip the rate-limit purge', async () => {
    const { opts, userNotifications, rateLimitService } = setup()
    await runPeriodicCleanup(opts)
    expect(userNotifications.retryUnregistrations).toHaveBeenCalledTimes(1)

    userNotifications.retryUnregistrations.mockRejectedValueOnce(new Error('db down'))
    await expect(runPeriodicCleanup(opts)).resolves.toBeUndefined()
    expect(rateLimitService.clearExpiredApiRateLimits).toHaveBeenCalledTimes(2)
  })

  it('still runs settings cleanup and the rate-limit purge when identity cleanup fails', async () => {
    const { opts, identityService, ttlCleanupService, rateLimitService } = setup()
    identityService.cleanup.mockRejectedValueOnce(new Error('db down'))

    await expect(runPeriodicCleanup(opts)).resolves.toBeUndefined()

    expect(ttlCleanupService.runCleanup).toHaveBeenCalledTimes(1)
    expect(rateLimitService.clearExpiredApiRateLimits).toHaveBeenCalledTimes(1)
  })

  it('still runs the rate-limit purge when settings cleanup fails', async () => {
    const { opts, identityService, ttlCleanupService, rateLimitService } = setup()
    ttlCleanupService.runCleanup.mockRejectedValueOnce(new Error('db down'))

    await expect(runPeriodicCleanup(opts)).resolves.toBeUndefined()

    expect(identityService.cleanup).toHaveBeenCalledTimes(1)
    expect(rateLimitService.clearExpiredApiRateLimits).toHaveBeenCalledTimes(1)
  })

  it('does not throw when the rate-limit purge fails', async () => {
    const { opts, rateLimitService } = setup()
    rateLimitService.clearExpiredApiRateLimits.mockRejectedValueOnce(new Error('db down'))

    await expect(runPeriodicCleanup(opts)).resolves.toBeUndefined()
  })
})

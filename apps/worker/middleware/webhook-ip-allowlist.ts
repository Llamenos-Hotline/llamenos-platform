import { createMiddleware } from 'hono/factory'
import type { AppEnv } from '../types'
import { createLogger } from '../lib/logger'
import { getClientIp } from '../lib/client-ip'
import { isIpInCidrs } from '../lib/ip-cidr'

const logger = createLogger('webhook-ip')

export function webhookIpAllowlist(provider: string) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const cidrKey = `${provider.toUpperCase()}_WEBHOOK_IPS`
    const cidrs = (c.env as unknown as Record<string, string | undefined>)[cidrKey]
    if (!cidrs) return next()

    const cidrList = cidrs.split(',').map(s => s.trim()).filter(Boolean)
    const clientIp = getClientIp(c.req.raw)
    if (!clientIp || !isIpInCidrs(clientIp, cidrList)) {
      logger.warn('Webhook IP not in allowlist', { provider })
      return c.text('Forbidden', 403)
    }
    return next()
  })
}

import { outageDocumentFileName } from '../telephony/outage-document'
import { webhookOrigin } from './provider-webhook-urls'

/**
 * Where a caller is sent when the app cannot answer (#2170).
 *
 * The deployment has one origin on purpose — no CDN, TLS terminated on the host
 * — so whatever takes it offline (a deploy restart, a database outage, a flood)
 * takes every webhook with it, and a provider that cannot reach one answers the
 * caller with its own generic error. Each provider can be given a second URL to
 * ask instead. That URL names a DIFFERENT host, holding only the static
 * documents `OutageFallbackService` exports: no credentials, no caller data and
 * no way back to the origin.
 *
 *   FALLBACK_BASE_URL     the https origin of that host
 *   OUTAGE_EXPORT_DIR     where the exporter writes the documents the relay copies there
 */

/** Path prefix of every outage document, on both the export directory's host and the fallback host. */
export const OUTAGE_PATH_PREFIX = '/outage'

/** The directory name of the instance-wide (hubless) provider's document. */
export const PLATFORM_OUTAGE_SCOPE = '_platform'

/** A hub id is a path segment on a host that serves files, so only an id that cannot climb out of it is exported. */
const SAFE_SCOPE = /^[A-Za-z0-9_-]{1,128}$/

export function isExportableScope(scope: string): boolean {
  return SAFE_SCOPE.test(scope)
}

export function outageScope(hubId: string | undefined): string {
  return hubId || PLATFORM_OUTAGE_SCOPE
}

/** `/outage/<scope>/answer.xml` — the same relative path on disk under the export directory and in the URL. */
export function outageDocumentPath(scope: string, fileName: string): string {
  return `${OUTAGE_PATH_PREFIX}/${scope}/${fileName}`
}

/**
 * The origin documents are served from, or undefined when none is configured.
 * Refused when it is not https, or when it is the origin the webhooks are
 * delivered to: a fallback on the host that is down is no fallback.
 */
export function fallbackOrigin(env: { FALLBACK_BASE_URL?: string; WEBHOOK_BASE_URL?: string; DOMAIN?: string }): string | undefined {
  const raw = env.FALLBACK_BASE_URL?.trim()
  if (!raw) return undefined
  const url = URL.canParse(raw) ? new URL(raw) : undefined
  if (url?.protocol !== 'https:' || !url.hostname) {
    throw new Error(
      '[llamenos] FALLBACK_BASE_URL must be an absolute https:// origin of the static host that answers callers ' +
      'while this server is down (e.g. https://fallback.example.org).',
    )
  }
  if (url.hostname === new URL(webhookOrigin(env)).hostname) {
    throw new Error(
      `[llamenos] FALLBACK_BASE_URL names ${url.hostname}, the host the providers deliver webhooks to. ` +
      'A fallback on the origin that is down answers nobody: point it at a different host.',
    )
  }
  return url.origin
}

/**
 * The fallback URL to register on a provider for a hub, or null when the
 * provider has no hosted-document fallback (the SIP-bridge PBXs answer in their
 * own dialplan).
 */
export function buildFallbackUrl(origin: string, hubId: string | undefined, provider: string): string | null {
  const fileName = outageDocumentFileName(provider)
  if (!fileName) return null
  const scope = outageScope(hubId)
  if (!isExportableScope(scope)) return null
  return `${origin}${outageDocumentPath(scope, fileName)}`
}

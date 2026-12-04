export interface BridgeConfig {
  bridgeUrl: string
  bridgeApiKey: string
  registeredNumber: string
}

/**
 * Why a send failed, as a closed code. The bridge's reply body quotes the
 * recipient's number (unregistered-user, rate-limit and untrusted-identity
 * errors all do), so that text never leaves this function: not into the audit
 * log, not into a log line, not into a response (#2138).
 */
export type SendFailureCode =
  | 'unregistered'
  | 'rate_limited'
  | 'untrusted_identity'
  | 'bridge_unreachable'
  | `http_${number}`

/** Map a failed bridge reply to a code. Reads the body; never returns any of it. */
export function classifyBridgeFailure(status: number, body: string): SendFailureCode {
  const text = body.toLowerCase()
  if (status === 429 || /rate.?limit/.test(text)) return 'rate_limited'
  if (/untrusted/.test(text)) return 'untrusted_identity'
  if (/unregistered|not registered/.test(text)) return 'unregistered'
  return `http_${status}`
}

export type SendResult = { ok: true } | { ok: false; code: SendFailureCode }

/**
 * Send a Signal message via signal-cli-rest-api.
 *
 * Docs: https://github.com/bbernhard/signal-cli-rest-api
 * Endpoint: POST /v2/send
 */
export async function sendSignalMessage(
  cfg: BridgeConfig,
  recipient: string,
  message: string,
  disappearingTimerSeconds: number | null
): Promise<SendResult> {
  const body: Record<string, unknown> = {
    number: cfg.registeredNumber,
    recipients: [recipient],
    message,
  }
  if (disappearingTimerSeconds !== null) {
    body.message_timer = disappearingTimerSeconds
  }
  try {
    const res = await fetch(`${cfg.bridgeUrl.replace(/\/+$/, '')}/v2/send`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.bridgeApiKey ? { authorization: `Bearer ${cfg.bridgeApiKey}` } : {}),
      },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      return { ok: false, code: classifyBridgeFailure(res.status, text) }
    }
    return { ok: true }
  } catch {
    return { ok: false, code: 'bridge_unreachable' }
  }
}

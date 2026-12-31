export interface BridgeConfig {
  bridgeUrl: string
  bridgeApiKey: string
  registeredNumber: string
}

/**
 * Why a send failed, as a closed code. The bridge's reply body quotes the
 * recipient (unregistered-user, rate-limit and untrusted-identity
 * errors all do), so that text never leaves this function: not into the audit
 * log, not into a log line, not into a response (#2138).
 */
export type SendFailureCode =
  | 'unregistered'
  | 'rate_limited'
  | 'untrusted_identity'
  | 'bridge_unreachable'
  | `http_${number}`

/**
 * A bridge failure, or the one failure the notifier decides itself: the conversation's
 * disappearing timer could not be set, so the message was not sent rather than sent
 * without the timer the hub configured (#3508).
 */
export type NotifyFailureCode = SendFailureCode | 'expiration_failed'

/** Map a failed bridge reply to a code. Reads the body; never returns any of it. */
export function classifyBridgeFailure(status: number, body: string): SendFailureCode {
  const text = body.toLowerCase()
  if (status === 429 || /rate.?limit/.test(text)) return 'rate_limited'
  if (/untrusted/.test(text)) return 'untrusted_identity'
  if (/unregistered|not registered/.test(text)) return 'unregistered'
  return `http_${status}`
}

export type SendResult = { ok: true } | { ok: false; code: SendFailureCode }

function bridgeUrlOf(cfg: BridgeConfig): string {
  return cfg.bridgeUrl.replace(/\/+$/, '')
}

function bridgeHeaders(cfg: BridgeConfig): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(cfg.bridgeApiKey ? { authorization: `Bearer ${cfg.bridgeApiKey}` } : {}),
  }
}

/**
 * Set the disappearing-message timer of the conversation between the registered
 * number and the user `username`, via `PUT /v1/contacts/{number}` with `expiration_in_seconds`
 * (0 turns it off). Docs: https://github.com/bbernhard/signal-cli-rest-api
 *
 * The bridge hands this route's `recipient` to signal-cli as it is, and signal-cli reads a bare
 * `name.01` there as a malformed phone number, so the username goes as `u:name.01`. `/v2/send`
 * is the opposite: it works out that a recipient is a username itself, and must not get the prefix.
 *
 * This is the only way to set a timer on the pinned bridge (0.102): `POST /v2/send` has
 * no timer field and silently ignores one (#3508). The timer belongs to the
 * conversation, so it applies to every message sent after this call and is not
 * re-sent per message. Never returns any of the bridge's reply (it names the recipient).
 *
 * Use {@link ExpirationTracker} to skip a call when
 * the timer is already what it should be.
 */
export async function setConversationExpiration(
  cfg: BridgeConfig,
  username: string,
  expirationSeconds: number
): Promise<SendResult> {
  try {
    const res = await fetch(
      `${bridgeUrlOf(cfg)}/v1/contacts/${encodeURIComponent(cfg.registeredNumber)}`,
      {
        method: 'PUT',
        headers: bridgeHeaders(cfg),
        body: JSON.stringify({ recipient: `u:${username}`, expiration_in_seconds: expirationSeconds }),
      }
    )
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      return { ok: false, code: classifyBridgeFailure(res.status, text) }
    }
    return { ok: true }
  } catch {
    return { ok: false, code: 'bridge_unreachable' }
  }
}

export type ExpirationOutcome =
  | { ok: true }
  /** `cause` is why the bridge refused; `code` is what to report. */
  | { ok: false; code: 'expiration_failed'; cause: SendFailureCode }

/**
 * Remembers the timer last applied to each conversation so it is set once per
 * recipient and again only when the configured value changes, not on every message.
 *
 * Keyed by an opaque caller-chosen key (the notifier uses the identifier HMAC), so the
 * plaintext username is held nowhere new. In memory only: after a restart the first
 * message to each recipient sets the timer again, which the bridge treats as a no-op
 * when unchanged. Only a successful set is remembered, so a failure is retried by the
 * next message instead of being forgotten.
 */
export class ExpirationTracker {
  private applied = new Map<string, number>()
  /** The latest ensure() per key. Calls for one key run one after another, so two messages racing with different values cannot leave the map naming a timer the bridge no longer holds. */
  private tail = new Map<string, Promise<unknown>>()

  ensure(
    cfg: BridgeConfig,
    key: string,
    username: string,
    expirationSeconds: number
  ): Promise<ExpirationOutcome> {
    const run = (this.tail.get(key) ?? Promise.resolve()).then(() =>
      this.apply(cfg, key, username, expirationSeconds)
    )
    const settled = run.finally(() => {
      if (this.tail.get(key) === settled) this.tail.delete(key)
    })
    this.tail.set(key, settled)
    return run
  }

  private async apply(
    cfg: BridgeConfig,
    key: string,
    username: string,
    expirationSeconds: number
  ): Promise<ExpirationOutcome> {
    if (this.applied.get(key) === expirationSeconds) return { ok: true }
    const result = await setConversationExpiration(cfg, username, expirationSeconds)
    if (!result.ok) {
      // The bridge may or may not have changed: forget what was applied so the next message sets it again.
      this.applied.delete(key)
      return { ok: false, code: 'expiration_failed', cause: result.code }
    }
    this.applied.set(key, expirationSeconds)
    return { ok: true }
  }
}

/**
 * Send a Signal message via signal-cli-rest-api.
 *
 * Docs: https://github.com/bbernhard/signal-cli-rest-api
 * Endpoint: POST /v2/send
 *
 * Carries no disappearing timer: `/v2/send` has none on the pinned bridge. Set the
 * conversation's timer first with {@link setConversationExpiration}.
 */
export async function sendSignalMessage(
  cfg: BridgeConfig,
  username: string,
  message: string
): Promise<SendResult> {
  try {
    const res = await fetch(`${bridgeUrlOf(cfg)}/v2/send`, {
      method: 'POST',
      headers: bridgeHeaders(cfg),
      body: JSON.stringify({ number: cfg.registeredNumber, recipients: [username], message }),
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

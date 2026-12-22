/**
 * The `X-Twilio-Signature` scheme, which SignalWire shares, as Twilio's SDKs
 * verify it (twilio-node `webhooks/webhooks.js`, `getExpectedTwilioSignature`).
 */
import { createHmac } from 'node:crypto'
import { timingSafeCompare } from './timing-safe'
import { buildWebhookUrl } from './webhook-url'

/**
 * The string Twilio signs: the full URL, query included, then each POST param as
 * name and value run together, decoded. Names are in code-unit order, and so are
 * the distinct values of a repeated name.
 */
export async function twilioSignedString(request: Request, webhookBaseUrl: string): Promise<string> {
  const params = new URLSearchParams(await request.clone().text())
  let signed = buildWebhookUrl(request, webhookBaseUrl).toString()
  for (const name of [...new Set(params.keys())].sort()) {
    for (const value of [...new Set(params.getAll(name))].sort()) signed += name + value
  }
  return signed
}

export async function hasValidTwilioSignature(
  request: Request,
  signature: string | null,
  authToken: string,
  webhookBaseUrl: string,
): Promise<boolean> {
  if (!signature || !authToken) return false
  const expected = createHmac('sha1', authToken).update(await twilioSignedString(request, webhookBaseUrl)).digest('base64')
  return timingSafeCompare(signature, expected)
}

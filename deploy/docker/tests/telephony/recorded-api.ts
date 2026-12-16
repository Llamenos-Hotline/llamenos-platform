/**
 * A hosted provider's REST API, recorded: every request createSipTrunk sends, in
 * order. The test replaces `safeFetch` with plain `fetch` (its SSRF guard would
 * resolve the vendor's name), and this stands in for `fetch`.
 */
import { vi } from 'vitest'

export interface ApiCall {
  method: string
  url: string
  /** The request body, decoded from JSON or a form */
  body: Record<string, unknown>
}

export interface RecordedApi {
  calls: ApiCall[]
  /** Status to answer with, by "METHOD url"; anything unlisted is 201 */
  statusFor: Record<string, number>
}

/** Stub `fetch`; `answer` is the success body for each request. Undo with `vi.unstubAllGlobals()`. */
export function recordApi(answer: (call: ApiCall) => object): RecordedApi {
  const api: RecordedApi = { calls: [], statusFor: {} }
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const raw = String(init.body ?? '')
    const body: Record<string, unknown> = raw.startsWith('{')
      ? (JSON.parse(raw) as Record<string, unknown>)
      : Object.fromEntries(new URLSearchParams(raw))
    const call: ApiCall = { method: init.method ?? 'GET', url: String(input), body }
    api.calls.push(call)
    const status = api.statusFor[`${call.method} ${call.url}`] ?? 201
    return Response.json(status < 300 ? answer(call) : { message: 'nope' }, { status })
  })
  return api
}

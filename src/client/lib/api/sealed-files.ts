import { request, getAuthHeaders, notifyAuthExpired, notifyApiActivity, ApiError, NetworkError, isRetryable, MAX_RETRIES, retryDelayMs, retryAfterMs, hubPath } from './client'
import { getApiUrl } from '../api-config'
import { netFetch } from '../net'
import type { OkResponse } from '@protocol/schemas'
import type { CompleteSealedFileBody, InitSealedFileBody, PutSegmentResponse, SealedFileResponse } from '@protocol/schemas/sealed-files'

// v2 files (#3245, files spec #3007 §4): always under the file's OWN hub — the
// hub of the record it is attached to — never the hub being browsed (#3008).

/** `POST /hubs/:hubId/files`: refused while the server's format-2 switch is off. */
export function initSealedFile(hubId: string, body: InitSealedFileBody) {
  return request<SealedFileResponse>(hubPath(hubId, '/files'), { method: 'POST', body: JSON.stringify(body), queueOffline: false })
}

/** `POST …/complete`: the server computes the root and verifies the signature. */
export function completeSealedFile(hubId: string, fileId: string, body: CompleteSealedFileBody) {
  return request<SealedFileResponse>(hubPath(hubId, `/files/${fileId}/complete`), { method: 'POST', body: JSON.stringify(body), queueOffline: false })
}

/** The file row with the caller's own headers only. */
export function getSealedFile(hubId: string, fileId: string) {
  return request<SealedFileResponse>(hubPath(hubId, `/files/${fileId}`))
}

/** Blobs first, then the row. */
export function deleteSealedFile(hubId: string, fileId: string) {
  return request<OkResponse>(hubPath(hubId, `/files/${fileId}`), { method: 'DELETE', queueOffline: false })
}

/**
 * One segment as raw bytes. A retry re-sends the SAME bytes, which the server
 * accepts idempotently (a different body at a held index is `409 segment_conflict`).
 */
export async function putSealedSegment(hubId: string, fileId: string, index: number, ciphertext: Uint8Array): Promise<PutSegmentResponse> {
  return segmentCall<PutSegmentResponse>(hubId, fileId, index, 'PUT', ciphertext, 'application/octet-stream', async res => res.json() as Promise<PutSegmentResponse>)
}

/** One stored segment's ciphertext. */
export async function getSealedSegment(hubId: string, fileId: string, index: number): Promise<Uint8Array> {
  return segmentCall<Uint8Array>(hubId, fileId, index, 'GET', undefined, undefined, async res => new Uint8Array(await res.arrayBuffer()))
}

async function segmentCall<T>(
  hubId: string,
  fileId: string,
  index: number,
  method: 'PUT' | 'GET',
  body: Uint8Array | undefined,
  contentType: string | undefined,
  read: (res: Response) => Promise<T>,
): Promise<T> {
  let serverHintMs: number | undefined
  let lastError: Error | null = null
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      await new Promise(r => setTimeout(r, retryDelayMs(attempt, serverHintMs)))
      serverHintMs = undefined
    }
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 30_000)
    try {
      const path = hubPath(hubId, `/files/${fileId}/segments/${index}`)
      const headers: Record<string, string> = await getAuthHeaders(method, path)
      if (contentType) headers['Content-Type'] = contentType
      const res = await netFetch(getApiUrl(path), { method, headers, body: body as BodyInit | undefined, signal: controller.signal })
      if (!res.ok) {
        if (res.status === 401 && 'Authorization' in headers) {
          if (attempt < MAX_RETRIES) { lastError = new ApiError(res.status, await res.text()); continue }
          notifyAuthExpired()
        }
        const err = new ApiError(res.status, await res.text())
        if (isRetryable(res.status) && attempt < MAX_RETRIES) { lastError = err; serverHintMs = retryAfterMs(res); continue }
        throw err
      }
      notifyApiActivity()
      return await read(res)
    } catch (err) {
      if (err instanceof ApiError) throw err
      lastError = err instanceof Error ? err : new Error(String(err))
      if (attempt < MAX_RETRIES) continue
      throw new NetworkError(lastError.message, lastError)
    } finally {
      clearTimeout(timeout)
    }
  }
  throw lastError ?? new Error('Segment request failed')
}

import { MAX_RETRIES, request } from './client'
import type {
  AppendSigchainLinkBody,
  DistributePukEnvelopesBody,
  DistributePukEnvelopesResponse,
  PukEnvelopeResponse,
  SigchainLinkRecord,
  SigchainResponse,
} from '@protocol/schemas'

// Identity writes are never queued offline (`NEVER_QUEUED_IDENTITY_PATHS`,
// lib/offline-queue.ts — the queue refuses them whoever asks, #4083). They
// retry a request the server never answered in place instead, because each is
// idempotent against the server's state: an append the server already took is
// refused on the retry as a sequence mismatch (409), which the identity step
// re-reads the chain on, and an envelope re-sent byte for byte is stored once.

// --- User sigchain (docs/protocol/PROTOCOL.md §4.37) ---

export async function getSigchain(userPubkey: string) {
  return request<SigchainResponse>(`/users/${userPubkey}/sigchain`)
}

export async function appendSigchainLink(userPubkey: string, body: AppendSigchainLinkBody) {
  return request<SigchainLinkRecord>(`/users/${userPubkey}/sigchain`, {
    method: 'POST',
    body: JSON.stringify(body),
    retries: MAX_RETRIES,
    queueOffline: false,
  })
}

// --- PUK envelopes (docs/protocol/PROTOCOL.md §4.38) ---

export async function distributePukEnvelopes(body: DistributePukEnvelopesBody) {
  return request<DistributePukEnvelopesResponse>('/puk/envelopes', {
    method: 'POST',
    body: JSON.stringify(body),
    retries: MAX_RETRIES,
    queueOffline: false,
  })
}

export async function getPukEnvelope(deviceId: string) {
  return request<PukEnvelopeResponse>(`/puk/envelopes/${encodeURIComponent(deviceId)}`)
}

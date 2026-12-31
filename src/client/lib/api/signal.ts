import { request, hp, ApiError } from './client'
import { netFetch } from '../net'
import type {
  SignalRegistrationState,
  SignalAccountInfo,
} from '@protocol/schemas/setup'
import { notifierRegisterResponseSchema } from '@protocol/schemas/signal-notification'
import type {
  SignalIdentityRecord,
  SignalQueueStats,
  SignalContactRecord,
  SignalContactRegistration,
  SidecarTokenResponse,
  NotifierRegisterPayload,
} from '@protocol/schemas/signal-notification'
import type { ConnectionTestResponse, OkResponse, SecurityPrefsPatch, SecurityPrefsResponse, SignalRegisterBody, SignalUnregisterBody, SignalVerifyBody } from '@protocol/schemas'

export type { SignalRegistrationState }
export type { SignalAccountInfo }
export type { SignalIdentityRecord }
export type { SignalQueueStats }
export type { SecurityPrefsResponse, SignalContactRecord }

// --- Signal Registration & Management ---

export async function signalRegister(data: SignalRegisterBody) {
  return request<SignalRegistrationState>('/setup/signal/register', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function signalVerify(data: SignalVerifyBody) {
  return request<SignalRegistrationState>('/setup/signal/verify', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function signalUnregister(data: SignalUnregisterBody) {
  return request<ConnectionTestResponse>('/setup/signal/unregister', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function getSignalAccountInfo() {
  return request<SignalAccountInfo>('/setup/signal/account')
}

export async function getSignalIdentities() {
  return request<{ identities: SignalIdentityRecord[] }>(hp('/messaging/signal/identities'))
}

export async function updateSignalIdentityTrust(uuid: string, trustLevel: string) {
  return request<{ success: boolean }>(hp('/messaging/signal/identities/trust'), {
    method: 'POST',
    body: JSON.stringify({ uuid, trustLevel }),
  })
}

export async function getSignalQueueStats() {
  return request<SignalQueueStats>(hp('/messaging/signal/queue/stats'))
}

// --- Signal Notification API ---

export async function getSignalContact(): Promise<SignalContactRecord | null> {
  try {
    return await request<SignalContactRecord>('/signal-notification/contact')
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null
    throw err
  }
}

export async function registerSignalContact(body: SignalContactRegistration) {
  return request<OkResponse>('/signal-notification/contact', {
    method: 'PUT',
    body: JSON.stringify(body),
  })
}

/** Mint the short-lived token that authorises one registration against the sidecar. */
export async function getSignalSidecarToken() {
  return request<SidecarTokenResponse>('/signal-notification/contact/sidecar-token', {
    method: 'POST',
    body: JSON.stringify({}),
  })
}

/**
 * Hand the plaintext identifier to the sidecar — never to the app server — and
 * return the hash it issues, which is all the app server gets to hold.
 *
 * The app's session credentials are deliberately NOT attached: the sidecar
 * authenticates this call by `token` alone, and the app's `Authorization` header
 * has no business reaching a different service. Goes through `netFetch`, so a
 * packaged build still only reaches an origin the Rust allowlist permits.
 */
async function postToSidecar(sidecarUrl: string, body: NotifierRegisterPayload): Promise<string> {
  const res = await netFetch(`${sidecarUrl.replace(/\/+$/, '')}/api/register-client`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new ApiError(res.status, await res.text())
  return notifierRegisterResponseSchema.parse(await res.json()).identifierHash
}

/**
 * Register a Signal contact: with the sidecar first, which alone can hash the
 * identifier, then with the app server under the hash it issued.
 *
 * A failure at any step leaves the app server as it was. A registration the app
 * server never confirms is deleted by the sidecar, so there is nothing to undo.
 */
export async function registerSignalContactEverywhere(
  contact: Omit<SignalContactRegistration, 'identifierHash'>,
  plaintextIdentifier: string,
): Promise<void> {
  const { token, sidecarUrl } = await getSignalSidecarToken()
  const identifierHash = await postToSidecar(sidecarUrl, {
    token,
    plaintextIdentifier,
    identifierType: contact.identifierType,
  })
  await registerSignalContact({ ...contact, identifierHash })
}

export async function deleteSignalContact() {
  return request<null>('/signal-notification/contact', { method: 'DELETE' })
}

export async function getSecurityPrefs() {
  return request<SecurityPrefsResponse>('/signal-notification/security-prefs')
}

export async function updateSecurityPrefs(patch: SecurityPrefsPatch) {
  return request<SecurityPrefsResponse>('/signal-notification/security-prefs', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  })
}

import { readFileSync, statSync } from 'node:fs'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { sha1 } from '@noble/hashes/legacy.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import type { TelephonyProviderConfig } from '@shared/types'
import { hasAnyHubAccess, type Role } from '@shared/permissions'
import { HMAC_SIP_VOLUNTEER_SECRET } from '@shared/crypto-labels'
import { SipConnectionParams } from './sip-tokens'
import { safeFetch } from '../lib/safe-fetch'
import { ariAuthorization, requireDeploymentAri, type DeploymentAri } from '../lib/deployment-ari'
import { createLogger } from '../lib/logger'

const logger = createLogger('telephony.registrar')

/**
 * Per-volunteer SIP registrar against the self-hosted Asterisk PBX.
 *
 * `/api/telephony/sip-token` issues REAL per-volunteer credentials: the
 * username is `vol_<pubkey16>` and the secret is derived per volunteer (never
 * the hub's credential). The matching PJSIP objects (auth + aor + endpoint)
 * are provisioned on the PBX through ARI's dynamic config API — the same
 * mechanism, and the same astdb store, as the SIP trunk (#1327).
 *
 * Why this exists at all is documented on `sipCredentialsMayBeIssued`
 * (#1203): every vendor generator returns the hub's SHARED trunk credential,
 * pointed at the vendor's SIP domain. Only infrastructure we run can host a
 * per-volunteer identity without leaking volunteer IPs and presence to a
 * third party.
 */

/** The dialplan context written for volunteer endpoints (asterisk-config/extensions.conf) */
export const VOLUNTEER_DIALPLAN_CONTEXT = 'volunteers-sframe'

/** TURN credentials are minted for this long; clients re-fetch /sip-token to renew. */
export const TURN_CREDENTIAL_TTL_SECONDS = 3_600

/**
 * Registration window the endpoint bounds a client to (seconds, jittered
 * client-side). Enforced server-side as the AOR's `maximum_expiration`.
 */
export const REGISTRATION_MAX_EXPIRY_SECONDS = 600

// ---------------------------------------------------------------------------
// Identity + secrets
// ---------------------------------------------------------------------------

/**
 * Every volunteer endpoint's username starts with this, so the PBX's endpoint
 * list can be filtered to volunteer registrations without a bookkeeping store.
 */
export const VOLUNTEER_USERNAME_PREFIX = 'vol_'

/** The SIP username every volunteer registers as: derived from their pubkey, unique per volunteer. */
export function volunteerSipUsername(pubkey: string): string {
  return `${VOLUNTEER_USERNAME_PREFIX}${pubkey.slice(0, 16)}`
}

const VOLUNTEER_RING_ENDPOINT_SUFFIX = '_ring'

/**
 * The PJSIP endpoint the PBX DIALS to ring a volunteer's app. It shares the
 * volunteer's AOR (and so their registered contact and its Path), and differs
 * from the endpoint the volunteer registers and calls through only in its
 * DTLS role. `provisionVolunteerEndpoint` explains why the two directions
 * need different roles (#3181).
 */
export function volunteerRingEndpoint(username: string): string {
  return `${username}${VOLUNTEER_RING_ENDPOINT_SUFFIX}`
}

function base64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * The security-event type whose count is a volunteer's SIP credential epoch
 * (see `deriveVolunteerSipSecret` and `sipCredentialEpoch`).
 */
export const SIP_REVOCATION_EVENT = 'sipIdentityRevoked'

/**
 * The per-volunteer endpoint secret: HMAC-SHA256 of the volunteer's SIP
 * username under a registrar-only server secret, domain-separated
 * (HMAC_SIP_VOLUNTEER_SECRET) so it can never be confused with another HMAC
 * in the system.
 *
 * Deriving (rather than drawing random per issuance) keeps /sip-token
 * idempotent: the same volunteer re-fetches the same credential, so a client
 * re-registering after a PBX restart needs no re-provisioning to authenticate.
 * Revocation is the ARI delete of the volunteer's PJSIP objects — the secret
 * string staying derivable is harmless once nothing on the PBX accepts it.
 * Rotating SIP_REGISTRAR_SECRET rotates every volunteer at once.
 *
 * `epoch` is how many times this volunteer's identity has already been
 * revoked. It keeps determinism *between* revocations while making
 * re-admission issue a credential the volunteer has never held: a secret that
 * leaked while they were out of the hub is not resurrected by letting them
 * back in. Epoch 0 — a volunteer who has never been revoked — is the bare
 * `label:username` message, so the first-issuance derivation is unchanged.
 */
export function deriveVolunteerSipSecret(masterSecret: string, username: string, epoch = 0): string {
  const message = epoch > 0
    ? `${HMAC_SIP_VOLUNTEER_SECRET}:${username}:${epoch}`
    : `${HMAC_SIP_VOLUNTEER_SECRET}:${username}`
  return base64url(hmac(sha256, utf8ToBytes(masterSecret), utf8ToBytes(message)))
}

// ---------------------------------------------------------------------------
// TURN credentials (RFC 8489 §, coturn's time-limited credential scheme)
// ---------------------------------------------------------------------------

export interface TurnCredentials {
  username: string
  credential: string
  /** Unix seconds after which coturn stops honouring these credentials. */
  expiresAt: number
}

/**
 * Time-limited TURN credentials in the shape coturn's `use-auth-secret` mode
 * verifies (the RFC 8489 long-term-credential REST convention): the username
 * carries the expiry (`<expiry>:<user>`) and the credential is
 * base64(HMAC-SHA1(static-auth-secret, username)). A seized credential dies
 * with its expiry, and nothing per-volunteer is stored on the TURN server.
 */
export function mintTurnCredentials(
  turnSecret: string,
  username: string,
  ttlSeconds: number = TURN_CREDENTIAL_TTL_SECONDS,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): TurnCredentials {
  const expiresAt = nowSeconds + ttlSeconds
  const turnUsername = `${expiresAt}:${username}`
  return {
    username: turnUsername,
    credential: btoa(String.fromCharCode(...hmac(sha1, utf8ToBytes(turnSecret), utf8ToBytes(turnUsername)))),
    expiresAt,
  }
}

// ---------------------------------------------------------------------------
// TLS trust anchor for the SIP edge
// ---------------------------------------------------------------------------

/** Env slice naming the SIP edge's public TLS trust anchor. */
export interface SipTlsAnchorEnv {
  /** The anchor inline, PEM. Takes precedence over the file. */
  SIP_TLS_CA_PEM?: string
  /** Path to the anchor, written by the SIP edge's entrypoint. */
  SIP_TLS_CA_FILE?: string
}

/** Refuse anything absurd: a trust anchor is a certificate or two, not a store. */
const MAX_ANCHOR_BYTES = 64 * 1024

const CERTIFICATE_BLOCK = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]*?-----END CERTIFICATE-----/g
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/

let anchorCache: { key: string; pem: string | undefined } | undefined

/**
 * Keep only the certificate blocks of a PEM.
 *
 * Safe by construction rather than by checking: whatever the operator pointed
 * us at — a bare certificate, a chain, or (by mistake) a combined
 * certificate+key file like the one Asterisk reads — only certificates can
 * leave this function, so private key material cannot reach a client even
 * through a misconfiguration.
 */
function certificatesOnly(pem: string, source: string): string | undefined {
  if (PRIVATE_KEY_BLOCK.test(pem)) {
    logger.error(
      'SIP TLS trust anchor holds private key material — publishing its certificates only. ' +
        'Point this at the certificate/chain, never at the keypair.',
      { source },
    )
  }
  const blocks = pem.match(CERTIFICATE_BLOCK)
  if (!blocks?.length) {
    logger.error('SIP TLS trust anchor contains no certificate — clients will fall back to the device trust store', {
      source,
    })
    return undefined
  }
  return `${blocks.join('\n')}\n`
}

/**
 * The SIP edge's public TLS trust anchor, or undefined when the deployment
 * publishes none.
 *
 * This is what lets a self-hoster run SIP over TLS with a self-signed PBX
 * certificate and still have clients VERIFY it: the anchor rides to the client
 * inside the authenticated `/api/telephony/sip-token` response, over the app's
 * own certificate-pinned HTTPS channel. Trust in the SIP leg therefore derives
 * from the API pin — there is no trust-on-first-use step and no reliance on
 * the device's public CA store for SIP.
 *
 * Undefined means "use whatever anchors the client already has", which is
 * correct only when the SIP edge serves a publicly-trusted certificate. It
 * never means "skip verification"; clients keep certificate verification on
 * either way.
 *
 * Note for client authors: liblinphone does NOT consult the platform trust
 * store for its SIP socket — it verifies against its own CA set. So this
 * anchor is not a convenience, it is the only way the PBX chain becomes
 * verifiable at all, on both mobile clients.
 *
 * Re-read when the file changes (size or mtime), so regenerating the PBX
 * certificate does not need an app restart.
 */
export function readSipTlsTrustAnchor(env: SipTlsAnchorEnv): string | undefined {
  const inline = env.SIP_TLS_CA_PEM?.trim()
  if (inline) {
    // Keyed on the CONTENT, not its length: two different anchors of the same
    // size would otherwise share a cache entry, and the second would silently
    // serve the first. (Raised in review; env vars are static for a process
    // lifetime in practice, but a cache that can be wrong is not worth having.)
    const key = `inline:${bytesToHex(sha256(utf8ToBytes(inline)))}`
    if (anchorCache?.key !== key) {
      anchorCache = { key, pem: certificatesOnly(inline, 'SIP_TLS_CA_PEM') }
    }
    return anchorCache.pem
  }

  const path = env.SIP_TLS_CA_FILE?.trim()
  if (!path) return undefined

  let key: string
  try {
    const stat = statSync(path)
    if (stat.size > MAX_ANCHOR_BYTES) {
      logger.error('SIP TLS trust anchor is implausibly large — ignoring it', { path, size: stat.size })
      return undefined
    }
    key = `file:${path}:${stat.mtimeMs}:${stat.size}`
  } catch {
    // The edge has not written it yet (first boot ordering), or the path is
    // wrong. Either way: no anchor rather than a stale one.
    logger.warn('SIP TLS trust anchor is not readable — clients will fall back to the device trust store', { path })
    return undefined
  }
  if (anchorCache?.key !== key) {
    try {
      anchorCache = { key, pem: certificatesOnly(readFileSync(path, 'utf8'), path) }
    } catch (err) {
      logger.error('SIP TLS trust anchor could not be read', { path, err })
      return undefined
    }
  }
  return anchorCache.pem
}

// ---------------------------------------------------------------------------
// SIP connection parameters issued to the client
// ---------------------------------------------------------------------------

/**
 * Build the per-volunteer SIP connection parameters for the self-hosted
 * registrar. Asterisk only — every vendor path stays on the refused shared
 * credential (see sipCredentialsMayBeIssued).
 */
export function buildVolunteerSipParams(
  config: TelephonyProviderConfig,
  username: string,
  secret: string,
  turn?: { host: string; credentials: TurnCredentials },
  tlsTrustAnchorPem?: string,
): SipConnectionParams {
  if (config.type !== 'asterisk') {
    throw new Error(`Per-volunteer SIP params are only issuable for provider: asterisk, not ${config.type}`)
  }
  if (!config.sipDomain) {
    throw new Error('Missing Asterisk registrar domain (sipDomain)')
  }

  const iceServers: SipConnectionParams['sip']['iceServers'] = []
  if (turn) {
    iceServers.push({ url: `stun:${turn.host}:3478` })
    iceServers.push({
      url: `turn:${turn.host}:3478?transport=udp`,
      username: turn.credentials.username,
      credential: turn.credentials.credential,
    })
    iceServers.push({
      url: `turn:${turn.host}:3478?transport=tcp`,
      username: turn.credentials.username,
      credential: turn.credentials.credential,
    })
  } else {
    // No TURN server configured: STUN against the registrar's host. The
    // relay-grade path needs TURN_HOST/TURN_SECRET set on the worker.
    iceServers.push({ url: `stun:${config.sipDomain}:3478` })
  }

  return {
    provider: 'asterisk',
    sip: {
      domain: config.sipDomain,
      transport: 'tls',
      username,
      password: secret,
      iceServers,
      mediaEncryption: 'dtls-srtp',
      // The anchor the client verifies the TLS chain against, when the SIP
      // edge does not serve a publicly-trusted certificate. Absent = verify
      // against the device trust store. Never "do not verify".
      ...(tlsTrustAnchorPem ? { tlsTrustAnchorPem } : {}),
    },
  }
}

// ---------------------------------------------------------------------------
// ARI provisioning
// ---------------------------------------------------------------------------

const VOLUNTEER_OBJECT_TYPES = ['auth', 'aor', 'endpoint'] as const
type VolunteerObjectType = (typeof VOLUNTEER_OBJECT_TYPES)[number]

/** ARI's dynamic config API for the res_pjsip objects of one volunteer endpoint. */
function ariConfigClient(ari: DeploymentAri) {
  const headers = { Authorization: ariAuthorization(ari) }
  const url = (type: VolunteerObjectType, id: string) =>
    `${ari.ariUrl}/asterisk/config/dynamic/res_pjsip/${type}/${encodeURIComponent(id)}`

  return {
    async put(type: VolunteerObjectType, id: string, fields: Record<string, string>): Promise<void> {
      const res = await safeFetch(url(type, id), {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: Object.entries(fields).map(([attribute, value]) => ({ attribute, value })),
        }),
        ssrfGuard: false,
      })
      // The success body echoes every field back, auth passwords included: never read it.
      if (!res.ok) {
        throw new Error(`Asterisk rejected the volunteer endpoint's ${type}: ${res.status}`)
      }
      await res.body?.cancel()
    },

    /** Delete the object if it exists. */
    async remove(type: VolunteerObjectType, id: string): Promise<void> {
      const res = await safeFetch(url(type, id), { method: 'DELETE', headers, ssrfGuard: false })
      if (!res.ok && res.status !== 404) {
        throw new Error(`Asterisk refused to remove the volunteer endpoint's ${type}: ${res.status}`)
      }
      await res.body?.cancel()
    },
  }
}

/**
 * The PBX's ARI endpoint — the deployment's (see lib/deployment-ari.ts), never
 * a field of the provider config the admin saved. `config` only says whether
 * this deployment's provider is the self-hosted PBX at all.
 */
function requireAri(config: TelephonyProviderConfig): DeploymentAri {
  if (config.type !== 'asterisk') throw new Error(`No SIP registrar for provider: ${config.type}`)
  return requireDeploymentAri()
}

/**
 * The media policy of a volunteer endpoint: the only media the PBX accepts from
 * (and offers to) a volunteer is DTLS-SRTP, profile `UDP/TLS/RTP/SAVP`
 * (RFC 5764 §4.1.2). Exported so the live tests provision exactly this and
 * cannot drift from it (#3147).
 *
 * `media_encryption: dtls` is what refuses everything else: plain `RTP/AVP` and
 * SDES `RTP/SAVP` (`a=crypto`) are a 488 with no channel.
 *
 * `use_avpf` is deliberately NOT set. With it unset the one profile Asterisk
 * accepts is `UDP/TLS/RTP/SAVP`, which is what every shipped client offers: the
 * Android and desktop Linphone cores set no AVPF mode, so they offer SAVP.
 * `use_avpf: yes` moves the accepted (and offered) profile to
 * `UDP/TLS/RTP/SAVPF` and makes Asterisk answer a 488 to a SAVP offer, so
 * setting it before every client offers SAVPF (`linphone_core_set_avpf_mode` /
 * `core.avpfMode = Enabled`) would take every volunteer's calls down. Turn it on
 * in the same change that lands the last client, not before (#3147).
 */
export const VOLUNTEER_MEDIA_POLICY = {
  // DTLS-SRTP (RFC 5764), and the client applies what this says rather than
  // hardcoding an algorithm — the pair that could not negotiate in #1188 was
  // a client mandating SDES-SRTP against this.
  //
  // Chosen over SDES-SRTP because SDES carries the media key in the SDP,
  // which the server reads and could log; a DTLS handshake derives it
  // between the endpoints, so the key never appears in signalling.
  //
  // It does NOT make the leg end-to-end: Asterisk terminates DTLS-SRTP, so
  // it holds the media key for this hop and can read the audio. Closing that
  // is SFrame's job (packages/crypto implements the key schedule, and this
  // endpoint's dialplan context is VOLUNTEER_DIALPLAN_CONTEXT —
  // `volunteers-sframe`). SFrame encrypts the RTP PAYLOAD underneath
  // whatever transport protection is in use, so this choice preserves that
  // path rather than foreclosing it — and DTLS-SRTP is the better hop-by-hop
  // layer to put underneath it. The constraint SFrame will add is that the
  // PBX must not transcode an SFrame stream, which means agreeing one
  // pass-through codec on both legs rather than the `ulaw,alaw,opus` set the
  // endpoint allows.
  media_encryption: 'dtls',
  // Without these, `media_encryption: dtls` is inert: Asterisk has no
  // certificate to offer, puts an EMPTY `a=fingerprint:SHA-256` in its SDP
  // answer, and every DTLS handshake the client attempts fails with
  // `tls alert bad certificate`. The call then reaches a running state with
  // no media at all — observed on a live PBX, which is why the e2e asserts
  // the handshake and not just the SDP.
  //
  // Auto-generated rather than pointed at the TLS keypair, deliberately:
  // DTLS-SRTP authenticates the peer by the fingerprint carried in the SDP,
  // which arrived over the TLS-protected signalling channel — the
  // certificate itself needs no CA and no identity, so a per-endpoint
  // ephemeral one is both sufficient and one less file for an operator to
  // place. `dtls_verify: fingerprint` is the matching check on the client's.
  dtls_auto_generate_cert: 'yes',
  dtls_verify: 'fingerprint',
} as const

/**
 * Provision (idempotently) the PJSIP objects for one volunteer: auth
 * (userpass against the derived secret), aor (single contact — one device per
 * volunteer, a new registration evicts the stale one), and TWO endpoints on
 * that one aor, which differ only in their DTLS-SRTP role:
 *
 *  - `<username>` is the endpoint the volunteer's client registers and calls
 *    through (identified by its username). Asterisk ANSWERS the client's offers
 *    here, so it is `dtls_setup: passive`;
 *  - `<username>_ring` (`volunteerRingEndpoint`) is the endpoint the PBX
 *    DIALS to ring the volunteer's app. Asterisk OFFERS here, so it is
 *    `dtls_setup: actpass`, and it can never be identified for an inbound
 *    request.
 *
 * In both directions the volunteer's client ends up the DTLS `active` side,
 * and so the side that starts the handshake. That is what `passive` was chosen
 * for: the client sits behind the NAT, so a handshake it starts goes outbound
 * and opens the mapping on the way. One the PBX starts has to arrive at a
 * mapping that does not exist yet. With `actpass` on the volunteer's endpoint,
 * Asterisk answered the client's actpass offer as `active`, and no media moved
 * at all on a live NATed run.
 *
 * Asterisk has one `dtls_setup` per endpoint, used as both its offer and its
 * answer preference, and no per-call override. That is why there are two
 * endpoints. A single `passive` endpoint OFFERS `setup:passive` when it rings
 * the app, which RFC 5763 §5 does not permit an offerer. liblinphone answers
 * that offer with no `a=setup` and no `a=fingerprint`, so DTLS can never start
 * and inbound in-app calls never connect (#3181, measured at Tier 2). The
 * client now refuses such an offer outright (apps/desktop/voice/src/offer.rs).
 *
 * sorcery.conf backs these objects with astdb on the asterisk-db volume, so
 * a provisioned endpoint survives a PBX restart; contacts stay in memory, so
 * which IP a volunteer registered from never reaches disk (#1207).
 */
export async function provisionVolunteerEndpoint(
  config: TelephonyProviderConfig,
  username: string,
  secret: string,
): Promise<void> {
  const ari = ariConfigClient(requireAri(config))

  await ari.put('auth', username, {
    auth_type: 'userpass',
    username,
    password: secret,
  })
  await ari.put('aor', username, {
    max_contacts: '1',
    remove_existing: 'yes',
    qualify_frequency: '60',
    // The client registers through the Kamailio edge, which puts itself on the
    // REGISTER's Path. Keeping it (and routing every INVITE for this contact
    // through it) is how the PBX reaches a client behind NAT: without it the
    // INVITE goes to the contact's own address or to the edge as a plain
    // request, and the edge has no way to tell it from a call to dispatch
    // (#3013).
    support_path: 'yes',
    // Asterisk grants min(requested, maximum_expiration), and its own default
    // maximum is 7200 s — without this a client asking for 3600 s holds a
    // binding for ~1 h (#3016). The registrar's reachability model (<= 600 s
    // binding + 60 s qualify) depends on this cap.
    maximum_expiration: String(REGISTRATION_MAX_EXPIRY_SECONDS),
  })
  // What both endpoints share: one aor, one auth, one media and NAT policy.
  const shared = {
    // Name-only caller ID round-trips astdb cleanly — a bare name cannot be
    // re-parsed as the number "unknown" (the trunk endpoint documents why).
    callerid: 'Llamenos volunteer',
    context: VOLUNTEER_DIALPLAN_CONTEXT,
    aors: username,
    // Inbound requests on either endpoint authenticate as the volunteer.
    auth: username,
    disallow: 'all',
    allow: 'ulaw,alaw,opus',
    direct_media: 'no',
    rtp_symmetric: 'yes',
    force_rport: 'yes',
    // 'no', and deliberately not 'yes': rewriting the contact to the packet's
    // source address replaces the client's own contact with the EDGE's, so the
    // INVITE is addressed to the proxy as if it were the callee. Its Path
    // (aor support_path) already carries the way back to the client.
    rewrite_contact: 'no',
    // The other half of wiring ICE. The client gathers host, server-reflexive
    // and TURN relay candidates from the `iceServers` above; without ICE on
    // the endpoint Asterisk DISCARDS them and falls back to rtp_symmetric
    // alone — which works for many NATs and not for the one this is for. With
    // it, connectivity checks nominate a pair that demonstrably carries
    // packets, and a volunteer behind a symmetric NAT is served by the relay
    // candidate (CoTURN forwards both halves, so no inbound mapping is needed).
    ice_support: 'yes',
    dtmf_mode: 'rfc4733',
    ...VOLUNTEER_MEDIA_POLICY,
  }
  // Answers the volunteer's offers: passive, so the client starts the handshake.
  await ari.put('endpoint', username, { ...shared, dtls_setup: 'passive' })
  // Offers to the volunteer's app: actpass, the one role an offerer may use
  // (RFC 5763 §5). The client answers `active` and starts the handshake. This
  // endpoint is only ever dialled: `identify_by: ip` with no `identify` object
  // naming it means no inbound request can ever be matched to it. `auth` is
  // still the volunteer's, as a second guard.
  await ari.put('endpoint', volunteerRingEndpoint(username), {
    ...shared,
    dtls_setup: 'actpass',
    identify_by: 'ip',
  })
}

/**
 * Revoke a volunteer's SIP identity: remove both endpoints, their aor and
 * their auth from the PBX. Deleting the objects — not the secret — is the
 * revocation: the derived secret becomes a string nothing accepts. Removal is
 * dependent-objects-first; a 404 counts as already gone.
 */
export async function removeVolunteerEndpoint(
  config: TelephonyProviderConfig,
  username: string,
): Promise<void> {
  const ari = ariConfigClient(requireAri(config))
  await ari.remove('endpoint', volunteerRingEndpoint(username))
  for (const type of [...VOLUNTEER_OBJECT_TYPES].reverse() as VolunteerObjectType[]) {
    await ari.remove(type, username)
  }
}

// ---------------------------------------------------------------------------
// Reachability (who can actually be sent an INVITE, right now)
// ---------------------------------------------------------------------------

/**
 * ARI's view of one PJSIP endpoint. `state` is the device state Asterisk
 * derives from the endpoint's AOR contacts: `online` only while at least one
 * contact is present AND answering the qualify.
 */
interface AriEndpointState {
  technology?: string
  resource?: string
  state?: 'online' | 'offline' | 'unknown'
}

/**
 * The volunteer SIP usernames the PBX holds a **reachable** registration for
 * right now — the set the ringing path may send an INVITE to (through each
 * one's `volunteerRingEndpoint`).
 *
 * Registration state lives at the PBX, not in our database, and this asks the
 * PBX rather than recording a registration event of our own. That choice is
 * the point: a registration event we wrote would still read "registered"
 * after the app was force-stopped, the device lost its network, or the PBX
 * restarted, and a stale yes means the call rings nobody — exactly the
 * failure in-app ringing exists to prevent. Asterisk's endpoint state cannot
 * say that: the AOR is provisioned with `qualify_frequency: 60`, so a contact
 * that stops answering OPTIONS drops to `offline` within a qualify cycle, and
 * a PBX restart loses the in-memory contacts (#1207) and reports `offline`
 * until the client re-registers.
 *
 * Only `online` counts. An endpoint whose state Asterisk cannot vouch for is
 * treated as unreachable, because the consequences are asymmetric: a false
 * "unreachable" still rings the volunteer's phone, while a false "reachable"
 * silently swallows a crisis call.
 *
 * One request serves the whole roster, so the cost does not grow with it.
 */
export async function listReachableVolunteerEndpoints(
  config: TelephonyProviderConfig,
): Promise<Set<string>> {
  const ari = requireAri(config)
  const res = await safeFetch(`${ari.ariUrl}/endpoints/PJSIP`, {
    headers: { Authorization: ariAuthorization(ari) },
    ssrfGuard: false,
  })
  if (!res.ok) {
    await res.body?.cancel()
    throw new Error(`Asterisk refused to report endpoint state: ${res.status}`)
  }
  const endpoints = (await res.json()) as AriEndpointState[]
  const reachable = new Set<string>()
  for (const endpoint of endpoints) {
    const resource = endpoint.resource
    if (typeof resource !== 'string') continue
    if (!resource.startsWith(VOLUNTEER_USERNAME_PREFIX)) continue
    // Judged on the RING endpoint, because that is the one the ringing path
    // dials. It shares the volunteer's aor, so its state is their
    // registration's. A volunteer whose ring endpoint is missing (provisioned
    // before it existed, or half-removed) reads unreachable: their phone still
    // rings, rather than an INVITE to an endpoint the PBX does not have.
    if (!resource.endsWith(VOLUNTEER_RING_ENDPOINT_SUFFIX)) continue
    if (endpoint.state !== 'online') continue
    reachable.add(resource.slice(0, -VOLUNTEER_RING_ENDPOINT_SUFFIX.length))
  }
  return reachable
}

// ---------------------------------------------------------------------------
// Route-facing orchestration
// ---------------------------------------------------------------------------

/** The slice of the service registry the registrar hooks need. */
export interface RegistrarServices {
  providerConfig: {
    getTelephonyProvider(serverKek?: string): Promise<TelephonyProviderConfig | null>
  }
  identity?: {
    getUserInternal(pubkey: string): Promise<{ roles: string[]; hubRoles?: { hubId: string; roleIds: string[] }[] } | null>
    emitSecurityEvent(
      userPubkey: string | null,
      eventType: string,
      deviceId: string | null,
      metadata?: Record<string, unknown>,
    ): Promise<void>
    countSecurityEvents(pubkey: string, eventType: string): Promise<number>
  }
}

/**
 * This volunteer's credential epoch: the number of times their SIP identity
 * has been revoked. Read from the append-only security-event log, so no
 * column has to carry it and the history is auditable. A registry without the
 * identity service (unit fixtures, the provider-switch cleanup) reads 0 —
 * the pre-revocation derivation.
 */
export async function sipCredentialEpoch(services: RegistrarServices, pubkey: string): Promise<number> {
  if (!services.identity) return 0
  try {
    return await services.identity.countSecurityEvents(pubkey, SIP_REVOCATION_EVENT)
  } catch (err) {
    // Reading the epoch must not deny a legitimate volunteer their
    // credential; the worst case is re-issuing the credential they already
    // hold, which is the pre-#1540 behaviour.
    logger.error('SIP epoch unreadable — issuing at epoch 0', { pubkey, err })
    return 0
  }
}

/**
 * Best-effort revocation of one volunteer's SIP identity, for the hooks that
 * already mean "this volunteer must hold nothing": account deletion and loss
 * of the last hub role. A no-op unless the provider is our own Asterisk —
 * vendors were never issued anything to revoke. Failure is logged loudly but
 * never blocks the admin action that triggered it (the identity record is
 * already gone; a leftover endpoint is re-revocable and cannot mint new
 * credentials).
 */
export async function revokeVolunteerSipIdentity(
  services: RegistrarServices,
  serverKek: string,
  pubkey: string,
): Promise<void> {
  let config: TelephonyProviderConfig | null = null
  try {
    config = await services.providerConfig.getTelephonyProvider(serverKek)
  } catch (err) {
    logger.error('SIP revocation: could not read telephony provider config', { pubkey, err })
    return
  }
  if (config?.type !== 'asterisk') return
  const username = volunteerSipUsername(pubkey)
  // Advance the epoch FIRST, and whether or not the PBX cooperates: a delete
  // that failed leaves the old secret live on the PBX, and the bumped epoch is
  // what makes the next issuance overwrite it with a credential the holder of
  // the old one does not have.
  await recordSipRevocation(services, pubkey, username)
  try {
    await removeVolunteerEndpoint(config, username)
    logger.info('SIP identity revoked', { username })
  } catch (err) {
    logger.error('SIP revocation: PBX refused to remove the volunteer endpoint', { pubkey, err })
  }
}

/**
 * Append the revocation to the security-event log — the volunteer's credential
 * epoch (see `sipCredentialEpoch`) and an admin-visible record of the
 * teardown.
 *
 * `userPubkey` is deliberately null and the pubkey lives in the metadata:
 * account deletion revokes as the user row goes away, where the FK would
 * either refuse the insert or null the column out from under the count.
 */
async function recordSipRevocation(
  services: RegistrarServices,
  pubkey: string,
  username: string,
): Promise<void> {
  if (!services.identity) return
  try {
    await services.identity.emitSecurityEvent(null, SIP_REVOCATION_EVENT, null, { pubkey, username })
  } catch (err) {
    logger.error('SIP revocation: could not record the revocation event', { pubkey, err })
  }
}

/**
 * Revoke this volunteer's SIP identity if the role change that just happened
 * left them with no hub role anywhere — the single rule every member-removal
 * and role-stripping path calls, so none of them carries its own copy.
 *
 * The predicate is `hasAnyHubAccess`, the same one `/sip-token` issues under
 * (via callerHasAnyHubAccess), so "may no longer be issued" and "must be torn
 * down" are one decision. A user row that is already gone counts as holding
 * nothing, and unreadable roles fail SAFE — revoke: a member wrongly stripped
 * of SIP re-provisions on their next /sip-token; a credential left live at the
 * PBX does not come back on its own.
 */
export async function revokeSipIdentityIfRoleless(
  services: RegistrarServices,
  serverKek: string,
  pubkey: string,
  allRoles: Role[],
): Promise<void> {
  let stillHasAccess = false
  try {
    const remaining = await services.identity?.getUserInternal(pubkey)
    stillHasAccess = remaining
      ? hasAnyHubAccess(remaining.roles ?? [], remaining.hubRoles ?? [], allRoles)
      : false
  } catch (err) {
    logger.warn('SIP revocation: remaining roles unreadable — revoking', { pubkey, err })
  }
  if (stillHasAccess) return
  await revokeVolunteerSipIdentity(services, serverKek, pubkey)
}

/**
 * Endpoint cleanup when the telephony provider configuration moves AWAY from
 * Asterisk: the gate stops issuing immediately, but the provisioned PJSIP
 * objects on the PBX would keep accepting registrations from anyone holding an
 * old credential, so tear them down. Every volunteer username is derivable
 * from the users table, so no bookkeeping store is needed.
 */
export async function removeAllVolunteerEndpoints(
  config: TelephonyProviderConfig,
  pubkeys: string[],
): Promise<{ removed: number; failed: number }> {
  let removed = 0
  let failed = 0
  for (const pubkey of pubkeys) {
    try {
      await removeVolunteerEndpoint(config, volunteerSipUsername(pubkey))
      removed += 1
    } catch (err) {
      failed += 1
      logger.error('SIP cleanup: failed to remove a volunteer endpoint', { pubkey, err })
    }
  }
  return { removed, failed }
}

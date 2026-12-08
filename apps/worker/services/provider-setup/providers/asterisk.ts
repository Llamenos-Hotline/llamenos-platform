import { isIPv4 } from 'node:net'
import type {
  OwnedNumber,
  AvailableNumber,
  SipTrunkCarrierState,
  SipTrunkStatus,
} from '@protocol/schemas/provider-setup'
import type { ProviderCapabilityImpl, ConnectionTestResult, SipTrunkConfig, SipTrunkRequest } from '../types'
import { ProviderApiError, ProviderUpstreamError } from '../types'
import { safeFetch } from '../../../lib/safe-fetch'
import { ariAuthorization, deploymentAri, requireDeploymentAri, type DeploymentAri } from '../../../lib/deployment-ari'
import { requireDeploymentSipEdge, type DeploymentSipEdge } from '../../../lib/deployment-sip-edge'

export const asteriskProvider: ProviderCapabilityImpl = {
  providerType: 'asterisk',
  capabilities: ['sipTrunks'],

  /**
   * Reach the PBX's ARI. The endpoint is the deployment's (ARI_REST_URL,
   * ARI_USERNAME, ARI_PASSWORD), never a stored or submitted credential, so
   * there is nothing here for a caller to point anywhere: what is tested is the
   * PBX this deployment runs, and `_credentials` is not consulted.
   */
  async testConnection(_credentials: Record<string, unknown>): Promise<ConnectionTestResult> {
    const ari = deploymentAri()
    if (!ari) {
      return {
        connected: false,
        latencyMs: 0,
        error: 'This deployment declares no Asterisk ARI endpoint (ARI_REST_URL, ARI_USERNAME, ARI_PASSWORD)',
        errorType: 'unknown',
      }
    }
    const start = Date.now()
    try {
      const res = await safeFetch(`${ari.ariUrl}/asterisk/info`, {
        headers: { Authorization: ariAuthorization(ari) },
        ssrfGuard: false,
      })
      if (!res.ok) {
        await res.text()
        return {
          connected: false,
          latencyMs: Date.now() - start,
          error: `Asterisk ARI error: ${res.status}`,
          errorType: res.status === 401 ? 'invalid_credentials' : 'unknown',
        } as ConnectionTestResult
      }
      return { connected: true, latencyMs: Date.now() - start }
    } catch (err) {
      return {
        connected: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : 'Network error',
        errorType: 'network_error',
      }
    }
  },

  async listOwnedNumbers(): Promise<OwnedNumber[]> {
    throw new ProviderApiError('Asterisk does not support number listing via API', 400, 'Not supported')
  },

  async searchAvailableNumbers(): Promise<AvailableNumber[]> {
    throw new ProviderApiError('Asterisk does not support number search via API', 400, 'Not supported')
  },

  async provisionNumber(): Promise<OwnedNumber> {
    throw new ProviderApiError('Asterisk does not support number provisioning via API', 400, 'Not supported')
  },

  async configureWebhooks(): Promise<void> {
    throw new ProviderApiError('Asterisk does not support webhook configuration via API', 400, 'Not supported')
  },

  /**
   * Point the PBX's SIP trunk at the operator's carrier.
   *
   * The trunk is PBX-wide — fixed ids, one carrier for every hub — so it is
   * provisioned on the PBX the DEPLOYMENT declared, never on one a hub named
   * (see lib/deployment-ari.ts), and the route that reaches this requires a
   * platform permission, not a hub's.
   *
   * Writes the whole trunk through ARI's dynamic config API — aor, endpoint,
   * identify, and for a registration trunk auth + registration — replacing any
   * trunk already there. sorcery.conf backs these objects with astdb on a
   * volume, so the trunk survives an Asterisk restart. The carrier issues any
   * credentials; they go to the PBX and nowhere else.
   *
   * Carrier traffic is identified as the trunk by the `X-Llamenos-Trunk`
   * header and by nothing else: the trunk endpoint says `identify_by: header`,
   * so pjsip.conf's `username` identifier, which every volunteer endpoint needs,
   * cannot select it by a From user (#3249). Nor by source address: behind the
   * edge every request reaches the PBX from Kamailio's address, so the address
   * says nothing.
   *
   * What makes the header believable is its VALUE (#3579): the trunk's id and
   * this deployment's SIP_TRUNK_HEADER_SECRET, which only the app and the edge
   * hold. Kamailio strips the header from everything it receives and writes it
   * back only on a request from a source it has authenticated as the carrier; a
   * request that reaches the PBX any other way cannot write the value.
   *
   * `inboundMatch`, the carrier's addresses (its SIP host when none are given),
   * is the EDGE's allowlist. It reaches no object here: it is returned for the
   * caller to store, and the edge pulls it (#3240).
   */
  async createSipTrunk(
    _credentials: Record<string, unknown>,
    request: SipTrunkRequest,
  ): Promise<SipTrunkConfig> {
    const deployment = declaredPbx()
    const edge = declaredSipEdge()
    const trunk = parseTrunkRequest(request, new URL(deployment.ariUrl).hostname)
    const ari = ariConfigClient(deployment)

    // Start from nothing: an update keeps every field it does not name, so a
    // registration trunk re-provisioned as IP-authenticated would keep its
    // outbound auth. Dependents first.
    for (const [type, id] of [...TRUNK_OBJECTS].reverse()) await ari.remove(type, id)

    if (trunk.auth) {
      await ari.put('auth', TRUNK_AUTH, {
        auth_type: 'userpass',
        username: trunk.auth.username,
        password: trunk.auth.password,
      })
    }
    await ari.put('aor', TRUNK, {
      contact: `sip:${trunk.domain}`,
      qualify_frequency: '60',
    })
    await ari.put('endpoint', TRUNK, {
      // astdb stores every field as text and re-parses it on each lookup, and
      // Asterisk writes an unset caller ID as "<unknown>" — which parses back as
      // the NUMBER "unknown", overriding every caller's number. A name-only
      // caller ID round-trips with no number, and then Asterisk takes both name
      // and number from each call's From header, exactly as when it is unset.
      callerid: TRUNK_CALLERID_NAME,
      context: 'from-trunk',
      disallow: 'all',
      allow: 'ulaw,alaw',
      aors: TRUNK,
      direct_media: 'no',
      rtp_symmetric: 'yes',
      force_rport: 'yes',
      rewrite_contact: 'yes',
      dtmf_mode: 'rfc4733',
      // The trunk has no inbound `auth`, so anything a client can write must
      // never select it: not a From user named `trunk`, not an auth username.
      // Only the identify object below, which matches the header the edge
      // stamps, may. Asterisk's default for this option includes `username`.
      identify_by: 'header',
      ...(trunk.auth && {
        outbound_auth: TRUNK_AUTH,
        from_user: trunk.auth.username,
        from_domain: trunk.host,
      }),
    })
    await ari.put('identify', TRUNK, {
      endpoint: TRUNK,
      match_header: `${TRUNK_HEADER}: ${TRUNK}.${edge.trunkHeaderSecret}`,
    })
    if (trunk.auth) {
      await ari.put('registration', TRUNK, {
        outbound_auth: TRUNK_AUTH,
        server_uri: `sip:${trunk.domain}`,
        client_uri: `sip:${trunk.auth.username}@${trunk.domain}`,
        contact_user: trunk.auth.username,
        retry_interval: '60',
        // No `line`: that parameter is a second way to identify the trunk that
        // bypasses the header, and a client can write it in a Request-URI.
        // Calls from a carrier we register with are identified like any other
        // carrier's — by the header the edge stamps on its source address — so
        // outbound registration and outbound calls need nothing from it. Nor
        // `endpoint`: Asterisk refuses one on a registration without `line`
        // ("An endpoint has been specified on outbound registration without
        // enabling line support"), and it exists only to name the line's endpoint.
      })
    }

    return { sipProvider: trunk.domain, sipUsername: trunk.auth?.username, carrierSources: trunk.carrierSources }
  },

  /**
   * Read the trunk back out of the PBX: whether one is written, who it points at, how it
   * authenticates and whether the PBX can reach the carrier.
   *
   * Only the objects that carry no secret are read — the `auth` object holds the carrier
   * password and is never fetched. ARI reports no outbound-registration state, so the carrier
   * is "reachable" when the PBX's qualify probe of it succeeds, which is as far as ARI can say.
   */
  async getSipTrunkStatus(_credentials: Record<string, unknown>): Promise<SipTrunkStatus> {
    const ari = ariConfigClient(declaredPbx())

    const aor = await ari.read('aor', TRUNK)
    if (!aor) return { provisioned: false }
    const registration = await ari.read('registration', TRUNK)

    const domain = aor.get('contact')?.replace(/^sip:/, '')
    const username = registration?.get('client_uri')?.match(/^sip:([^@]+)@/)?.[1]
    return {
      provisioned: true,
      domain,
      authentication: registration ? 'registration' : 'ip',
      username,
      carrier: await ari.carrierState(TRUNK),
    }
  },
}

/**
 * The PBX has exactly one trunk, under fixed ids: the sip-bridge rings
 * volunteers as PJSIP/<number>@trunk and extensions.conf answers the carrier in
 * [from-trunk]. In creation order — each object refers only to earlier ones.
 */
export const TRUNK = 'trunk'
/**
 * What identifies the trunk's calls: the header Kamailio stamps on a request
 * from the carrier, valued `<trunk id>.<SIP_TRUNK_HEADER_SECRET>`.
 * deploy/docker/kamailio and the Ansible kamailio role write it; pjsip.conf's
 * `endpoint_identifier_order` lets it identify an endpoint.
 */
export const TRUNK_HEADER = 'X-Llamenos-Trunk'
const TRUNK_AUTH = 'trunk-auth'
/** Never presented: see the endpoint's `callerid` in createSipTrunk */
const TRUNK_CALLERID_NAME = 'Carrier trunk'
const TRUNK_OBJECTS = [
  ['auth', TRUNK_AUTH],
  ['aor', TRUNK],
  ['endpoint', TRUNK],
  ['identify', TRUNK],
  ['registration', TRUNK],
] as const
type TrunkObjectType = (typeof TRUNK_OBJECTS)[number][0]

// A host[:port] (hostname or IPv4); an inbound address may also be an IPv4 CIDR.
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::\d{1,5})?$/
const MATCH_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?:\/\d{1,2})?$/
/** Nothing but digits and dots is meant as an IPv4 address, not a hostname */
const NUMERIC_RE = /^[0-9.]+$/
// The user part of a SIP URI, restricted to what carriers actually issue.
const SIP_USER_RE = /^[A-Za-z0-9._~+-]{1,64}$/
/** Names of the SIP edge and the PBX on the compose network — never a carrier */
const INTERNAL_SIP_HOSTS = new Set(['kamailio', 'asterisk', 'localhost'])
/** Shorter than this is "every address", not a carrier's network */
const MIN_INBOUND_PREFIX = 8
/** The edge holds the whole resolved list in a fixed buffer (kamailio.cfg `pv_buffer_size`) */
const MAX_CARRIER_SOURCES = 64

interface TrunkSpec {
  domain: string
  host: string
  auth?: { username: string; password: string }
  carrierSources: string[]
}

/**
 * The carrier's source addresses: the SIP edge's allowlist, which is where the
 * carrier is authenticated. Refused when an entry names something that is not a
 * carrier — the edge or the PBX, a loopback or unspecified address, or a network
 * wide enough to be anyone — or is something the edge cannot match. Naming the
 * edge would make every request the edge relays the carrier's.
 */
function validateCarrierSources(sources: string[], pbxHost: string): string[] {
  const invalid = (reason: string) => new ProviderApiError(reason, 400, 'Invalid SIP trunk')
  const malformed = 'Inbound addresses must be hostnames, IPv4 addresses or IPv4 CIDRs'
  const entries = sources.map((m) => m.trim())
  if (entries.length === 0 || !entries.every((m) => MATCH_RE.test(m))) throw invalid(malformed)
  if (entries.length > MAX_CARRIER_SOURCES) {
    throw invalid(`List at most ${MAX_CARRIER_SOURCES} inbound addresses: use CIDRs for a carrier's ranges`)
  }
  for (const entry of entries) {
    const [address, prefix] = entry.split('/')
    const lower = address.toLowerCase()
    if (INTERNAL_SIP_HOSTS.has(lower) || lower === pbxHost.toLowerCase() || /^(0|127)\./.test(address)) {
      throw invalid(
        `Inbound address ${entry} is the SIP edge, the PBX or this host, not the carrier. List the carrier's own source addresses`,
      )
    }
    if ((prefix !== undefined || NUMERIC_RE.test(address)) && !isIPv4(address)) throw invalid(malformed)
    if (prefix !== undefined) {
      if (Number(prefix) > 32) throw invalid(malformed)
      if (Number(prefix) < MIN_INBOUND_PREFIX) {
        throw invalid(`Inbound network ${entry} is too wide to be a carrier: use a prefix of /${MIN_INBOUND_PREFIX} or longer`)
      }
    }
  }
  return entries
}

function parseTrunkRequest(request: SipTrunkRequest, pbxHost: string): TrunkSpec {
  const invalid = (reason: string) => new ProviderApiError(reason, 400, 'Invalid SIP trunk')
  const domain = request.domain.trim()
  if (!HOST_RE.test(domain)) throw invalid('Carrier SIP host must be a hostname or IPv4 address, optionally with :port')
  const host = domain.split(':')[0]

  const { username, password } = request
  if (Boolean(username) !== Boolean(password)) {
    throw invalid('Set both the carrier username and password (registration trunk) or neither (IP-authenticated trunk)')
  }
  if (username && !SIP_USER_RE.test(username)) throw invalid('Carrier username contains characters a SIP URI cannot carry')

  return {
    domain,
    host,
    auth: username && password ? { username, password } : undefined,
    // With no list the carrier's SIP host is the allowlist, held to the same rule.
    carrierSources: validateCarrierSources(request.inboundMatch ?? [host], pbxHost),
  }
}

/** The deployment's PBX, for the trunk paths, which cannot proceed without one */
function declaredPbx(): DeploymentAri {
  try {
    return requireDeploymentAri()
  } catch (err) {
    throw new ProviderApiError(err instanceof Error ? err.message : 'No ARI endpoint', 503, 'PBX not declared')
  }
}

/** The deployment's SIP edge, without which a trunk could not take a call */
function declaredSipEdge(): DeploymentSipEdge {
  try {
    return requireDeploymentSipEdge()
  } catch (err) {
    throw new ProviderApiError(err instanceof Error ? err.message : 'No SIP edge', 503, 'SIP edge not declared')
  }
}

/** ARI's dynamic config API for the res_pjsip objects of the trunk */
function ariConfigClient(ari: DeploymentAri) {
  const headers = { Authorization: ariAuthorization(ari) }
  const url = (type: TrunkObjectType, id: string) =>
    `${ari.ariUrl}/asterisk/config/dynamic/res_pjsip/${type}/${encodeURIComponent(id)}`

  return {
    async put(type: TrunkObjectType, id: string, fields: Record<string, string>): Promise<void> {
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
        throw new ProviderUpstreamError(`Asterisk rejected the SIP trunk's ${type}`, res.status, await res.text())
      }
      await res.body?.cancel()
    },

    /** The object's fields, or undefined when it does not exist */
    async read(type: TrunkObjectType, id: string): Promise<Map<string, string> | undefined> {
      const res = await safeFetch(url(type, id), { headers, ssrfGuard: false })
      if (res.status === 404) {
        await res.body?.cancel()
        return undefined
      }
      if (!res.ok) {
        throw new ProviderUpstreamError(`Asterisk refused to read the SIP trunk's ${type}`, res.status, await res.text())
      }
      const tuples = (await res.json()) as { attribute: string; value: string }[]
      return new Map(tuples.map(({ attribute, value }) => [attribute, value]))
    },

    /** The PBX's own view of the endpoint, from its qualify probe of the carrier */
    async carrierState(endpoint: string): Promise<SipTrunkCarrierState> {
      const res = await safeFetch(`${ari.ariUrl}/endpoints/PJSIP/${encodeURIComponent(endpoint)}`, {
        headers,
        ssrfGuard: false,
      })
      if (!res.ok) {
        await res.body?.cancel()
        return 'unknown'
      }
      const { state } = (await res.json()) as { state?: string }
      return state === 'online' ? 'reachable' : state === 'offline' ? 'unreachable' : 'unknown'
    },

    /** Delete the object if it exists */
    async remove(type: TrunkObjectType, id: string): Promise<void> {
      const res = await safeFetch(url(type, id), { method: 'DELETE', headers, ssrfGuard: false })
      if (!res.ok && res.status !== 404) {
        throw new ProviderUpstreamError(`Asterisk refused to remove the SIP trunk's ${type}`, res.status, await res.text())
      }
      await res.body?.cancel()
    },
  }
}

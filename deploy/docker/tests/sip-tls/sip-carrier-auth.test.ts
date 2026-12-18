/**
 * Behind the SIP edge the carrier is authenticated AT the edge, and the PBX is
 * told which trunk a request is from by a header only the edge can write (#3232).
 *
 * The PBX cannot do it itself. It sees every relayed request from Kamailio's
 * address, so identifying the trunk by source IP means naming the edge — and
 * then everything that can reach Kamailio's published UDP/TCP 5060 is the
 * carrier: forged callers, evaded bans, volunteers' phones rung out through the
 * real trunk at the operator's cost. The design this pins:
 *
 *   1. the edge strips `X-Llamenos-Trunk` from EVERY request, first of all;
 *   2. a request on UDP/TCP 5060 from neither the PBX nor a carrier address is
 *      refused with 403 and not relayed — including in-dialog requests;
 *   3. a carrier's INITIAL request is stamped
 *      `X-Llamenos-Trunk: <trunk id>.<per-deployment secret>` (#3579), and the
 *      carriers are the list the edge pulls from the app (#3240), the one writer;
 *   4. Asterisk identifies the trunk by that header, never by source address;
 *   5. the secret is what makes the header believable; as well, nothing may
 *      publish Asterisk's SIP listeners;
 *   6. a request inside a dialog is relayed to the request-URI its sender chose,
 *      so it is relayed only for a dialog the edge itself recorded (#3239) — and
 *      the Route's `received` is never honoured for it, which is what keeps the
 *      proxy from sending the PBX's BYE to itself.
 *
 * asterisk-call.e2e.ts measures 2, 3 and 6 against a real stack, from the PBX's
 * side. It needs Docker and runs from a script, so these pin the same facts at
 * the source, and — what an e2e on one config cannot — that the docker config and
 * the Ansible template, which are two separate files, say the same thing.
 */
import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { TRUNK_HEADER } from '../../../../apps/worker/services/provider-setup/providers/asterisk'

const DEPLOY = path.resolve(__dirname, '../../..')
const DOCKER = path.join(DEPLOY, 'docker')
const ANSIBLE = path.join(DEPLOY, 'ansible')
const read = (p: string) => readFileSync(p, 'utf8')

/** Config text without comment lines, so an explanatory comment cannot satisfy or trip a check. */
const code = (text: string) =>
  text
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n')

/** The body of `route[NAME] { … }` or `request_route { … }`, by brace matching */
function routeBody(cfg: string, header: string): string {
  const start = cfg.indexOf(header)
  expect(start, `${header} is in the config`).toBeGreaterThanOrEqual(0)
  const open = cfg.indexOf('{', start)
  let depth = 0
  for (let i = open; i < cfg.length; i++) {
    if (cfg[i] === '{') depth++
    else if (cfg[i] === '}' && --depth === 0) return cfg.slice(open + 1, i)
  }
  throw new Error(`unterminated ${header}`)
}

/** Statements with whitespace collapsed, so two files that differ only in layout compare equal */
const normalise = (body: string) => body.replace(/\s+/g, ' ').trim()

/** The one header write: the trunk id from the pulled list, and the deployment's secret */
const STAMP = `append_hf("${TRUNK_HEADER}: $(sht(carriers=>list){s.select,0,|}).$env(SIP_TRUNK_HEADER_SECRET)\\r\\n")`

const CONFIGS = {
  docker: code(read(path.join(DOCKER, 'kamailio/kamailio.cfg'))),
  ansible: code(read(path.join(ANSIBLE, 'roles/kamailio/templates/kamailio.cfg.j2'))),
} as const

describe.each(Object.entries(CONFIGS))('%s Kamailio config: the carrier is authenticated at the edge', (_name, cfg) => {
  it('strips the trunk header from every request before anything else looks at it', () => {
    const first = routeBody(cfg, 'request_route').trim().split('\n')[0].trim()
    expect(first).toBe(`remove_hf("${TRUNK_HEADER}");`)
  })

  it('writes the trunk header in exactly one place: the carrier branch of route[CARRIER]', () => {
    const writes = cfg.split('\n').filter((line) => /append_hf\("X-Llamenos-Trunk/i.test(line)).map((line) => line.trim())
    expect(writes).toEqual([`${STAMP};`])
    // …and nothing else writes a header of that name another way.
    expect(cfg.match(/insert_hf|add_hf|\$hdr\(X-Llamenos/gi) ?? []).toEqual([])
    expect(routeBody(cfg, 'route[CARRIER]')).toContain(STAMP)
  })

  it('stamps only the initial request of a listed carrier, and refuses every other initial request on 5060', () => {
    // In order: clients (TLS) pass unstamped, the PBX passes unstamped, a listed
    // carrier passes — stamped only outside a dialog, where the request's
    // destination is not the sender's to choose — an in-dialog request from
    // anyone else passes UNSTAMPED (to the dialog check), and any other initial
    // request is refused and not relayed.
    expect(normalise(routeBody(cfg, 'route[CARRIER]'))).toBe(
      'if ($pr == "tls") { return; } if (ds_is_from_list("1")) { return; } '
        + 'if ($sht(carriers=>list) != $null && is_in_subnet($si, "$(sht(carriers=>list){s.select,1,|})")) { '
        + `if (!has_totag()) { ${STAMP}; } return; } `
        + 'if (has_totag()) { return; } '
        + 'xlog("L_WARN", "refused $rm: not the PBX and not a carrier\\n"); '
        + 'sl_send_reply("403", "Forbidden"); exit;',
    )
  })

  it('pulls the list from the app\'s internal route with the edge token, and keeps it through a failure', () => {
    const pull = normalise(routeBody(cfg, 'route[CARRIERPULL]'))
    expect(pull).toContain(
      'http_client_query("$env(SIP_EDGE_APP_URL)/internal/sip-edge/carrier-sources", "", "Authorization: $var(auth)", "$var(body)")',
    )
    // …and the timer is what sets that credential to the edge's own token.
    expect(normalise(routeBody(cfg, 'route[CARRIERTICK]'))).toContain('$var(auth) = "Bearer $env(SIP_EDGE_TOKEN)"; route(CARRIERPULL);')
    // Anything but a 200 list returns before the table is touched.
    const refusal = pull.indexOf('return -1;')
    expect(refusal).toBeGreaterThan(pull.indexOf('$var(code) != 200 || !jansson_array_size'))
    expect(pull.indexOf('$sht(carriers=>')).toBeGreaterThan(refusal)
    // The edge holds an entry to the same floor the app does: nothing wider than /8.
    expect(pull).toContain('/([89]|[12][0-9]|3[0-2])$')
    // The token goes to the app alone.
    expect(cfg).toContain('modparam("http_client", "httpredirect", 0)')
    expect(cfg).toContain('modparam("http_client", "query_result", 0)')
  })

  it('pulls on a timer, and when the app asks on the control listener with a credential the APP verifies', () => {
    expect(cfg).toContain('modparam("rtimer", "exec", "timer=carriers;route=CARRIERTICK")')
    expect(normalise(routeBody(cfg, 'route[CARRIERTICK]'))).toContain('route(CARRIERPULL);')
    const http = normalise(routeBody(cfg, 'event_route[xhttp:request]'))
    // Refusals first: another listener, then a request with no bearer credential of the
    // token's shape, then any other request. Only then is the credential forwarded to
    // the app, which compares it in constant time; the app's 401 is the caller's 403.
    expect(http).toMatch(/^if \(\$Rp != 5070\) \{ [^}]*exit; \} if \(!\(\$hdr\(Authorization\) =~ "\^Bearer \[A-Za-z0-9_-\]\{32,\}\$"\)\) \{ xhttp_reply\("403"/)
    expect(http).toContain('if ($rm != "POST" || $hu != "/carriers/reload")')
    expect(http).toContain('$var(auth) = $hdr(Authorization); route(CARRIERPULL); if ($rc < 0) { if ($var(code) == 401) { xhttp_reply("403"')
    expect(http.indexOf('$var(auth) = $hdr(Authorization);')).toBeGreaterThan(http.indexOf('/carriers/reload'))
    expect(http.indexOf('route(CARRIERPULL);')).toBeGreaterThan(http.indexOf('$var(auth) = $hdr(Authorization);'))
  })

  it('never compares the edge token or a presented bearer credential with a Kamailio operator', () => {
    // `==`, `!=` and `=~` stop at the first byte that differs: a timing oracle on a secret.
    // The one constant-time comparison is the app's (routes/sip-edge.ts), so the token is
    // only ever SENT from here, and a presented credential is only shape-checked and forwarded.
    const lines = cfg.split('\n').map((line) => line.trim())
    const tokenUses = lines.filter((line) => line.includes('SIP_EDGE_TOKEN'))
    expect(tokenUses).toEqual(['$var(auth) = "Bearer $env(SIP_EDGE_TOKEN)";'])
    const authorizationUses = lines.filter((line) => /\$hdr\(Authorization\)/i.test(line))
    expect(authorizationUses).toEqual([
      'if (!($hdr(Authorization) =~ "^Bearer [A-Za-z0-9_-]{32,}$")) {',
      '$var(auth) = $hdr(Authorization);',
    ])
  })

  it('takes no SIP on the control listener', () => {
    expect(normalise(routeBody(cfg, 'route[REQINIT]')).startsWith('if ($Rp == 5070) { exit; }')).toBe(true)
  })

  it('applies the gate before the edge answers or relays anything', () => {
    const reqinit = routeBody(cfg, 'route[REQINIT]')
    const gate = reqinit.indexOf('route(CARRIER);')
    expect(gate, 'REQINIT calls route(CARRIER)').toBeGreaterThanOrEqual(0)
    // After the sanity check, so a malformed message is dropped rather than judged…
    expect(gate).toBeGreaterThan(reqinit.indexOf('sanity_check('))
    // …and before anything the edge answers (keep-alive OPTIONS) or relays (loose routing, REGISTER).
    for (const later of ['sl_send_reply(', 'route(RELAY)', 'route(DISPATCH)', 'loose_route(', 't_relay(']) {
      const at = reqinit.indexOf(later, gate + 1)
      expect(at === -1 || at > gate, `${later} comes after the gate`).toBe(true)
    }
    for (const earlier of ['sl_send_reply(', 'route(RELAY)', 'route(DISPATCH)', 'loose_route(', 't_relay(']) {
      const at = reqinit.indexOf(earlier)
      expect(at === -1 || at > gate, `${earlier} is not reached before the gate`).toBe(true)
    }
    // REQINIT is the first thing request_route does after the strip.
    expect(routeBody(cfg, 'request_route').trim().split('\n').map((l) => l.trim()).filter(Boolean)[1]).toBe('route(REQINIT);')
  })

  it('has no other source of carriers', () => {
    expect(cfg).not.toMatch(/permissions\.so|address_file|allow_source_address|carrier-addresses/)
  })
})

describe('the docker config and the Ansible template agree', () => {
  it.each(['route[CARRIER]', 'route[CARRIERTICK]', 'route[CARRIERPULL]', 'event_route[xhttp:request]'])(
    '%s is the same in both',
    (header) => {
      expect(normalise(routeBody(CONFIGS.docker, header))).toBe(normalise(routeBody(CONFIGS.ansible, header)))
    },
  )

  it('both load and configure the pull modules the same way', () => {
    const pull = (cfg: string) =>
      cfg.match(/(?:loadmodule "(?:htable|ipops|rtimer|http_client|jansson|xhttp)\.so"|modparam\("(?:http_client|rtimer)"[^\n]*\)|modparam\("htable", "htable", "carriers[^\n]*\)|^(?:max_while_loops|pv_buffer_size)=\d+)/gm)
    expect(pull(CONFIGS.docker)).toEqual(pull(CONFIGS.ansible))
    expect(pull(CONFIGS.docker)).toHaveLength(14)
  })

  it('both load the dialog module with the same parameters', () => {
    const dialog = (cfg: string) => cfg.match(/(?:loadmodule "dialog\.so"|modparam\("dialog"[^)]*\))/g)
    expect(dialog(CONFIGS.docker)).toEqual(dialog(CONFIGS.ansible))
    expect(dialog(CONFIGS.docker)).toHaveLength(2)
  })

  it('both strip first and gate inside REQINIT', () => {
    for (const cfg of Object.values(CONFIGS)) {
      expect(normalise(routeBody(cfg, 'request_route')).startsWith(`remove_hf("${TRUNK_HEADER}"); route(REQINIT);`)).toBe(true)
    }
  })
})

describe.each(Object.entries(CONFIGS))('%s Kamailio config: a request inside a dialog is relayed only for a dialog the edge recorded (#3239)', (name, cfg) => {
  // The docker config does it in route[WITHINDLG], called from request_route; the
  // Ansible template inside route[REQINIT]. The statements are the same.
  const where = name === 'docker' ? 'route[WITHINDLG]' : 'route[REQINIT]'
  const body = () => normalise(routeBody(cfg, where))

  it('loads the dialog module, in memory, matching by Call-ID and tags without the cookie', () => {
    expect(cfg).toContain('loadmodule "dialog.so"')
    expect(cfg).toContain('modparam("dialog", "dlg_match_mode", 1)')
    expect(cfg).not.toMatch(/modparam\("dialog", "db_(?:url|mode)"/)
  })

  it('refuses a request it has no dialog for, unless the PBX sent it, before it routes anything', () => {
    expect(body()).toContain(
      'if (has_totag()) { if (!ds_is_from_list("1") && !is_known_dlg()) { xlog("L_WARN", "refused in-dialog $rm: no dialog this edge recorded\\n"); if (!is_method("ACK")) { sl_send_reply("403", "Forbidden"); } exit; } if (loose_route()) {',
    )
  })

  it('relays an in-dialog request to its request-URI, never to a Route\'s received address, whoever sent it', () => {
    expect(body()).toContain('if (loose_route()) { $du = $null; route(RELAY); }')
    // Not conditional on the source: for the PBX's BYE it is what stops a second pass through the proxy.
  })

  it('records the dialog before anything relays or record-routes a request', () => {
    const request = normalise(routeBody(cfg, name === 'docker' ? 'request_route' : 'route[REQINIT]'))
    const recorded = request.indexOf('dlg_manage();')
    expect(recorded, 'dlg_manage() is called').toBeGreaterThanOrEqual(0)
    for (const later of name === 'docker' ? ['route(WITHINDLG)', 'record_route(', 'route(DISPATCH)', 'route(TOCLIENT)'] : ['loose_route(', 'route(RELAY)']) {
      const at = request.indexOf(later)
      expect(at === -1 || at > recorded, `dlg_manage() comes before ${later}`).toBe(true)
    }
  })
})

describe('compose and Ansible wire the edge and the app to the same secrets and route (#3240, #3579)', () => {
  const SECRETS = ['SIP_TRUNK_HEADER_SECRET', 'SIP_EDGE_TOKEN'] as const

  /** The text of one service in a compose file, by its two-space-indented key */
  function service(file: string, name: string): string {
    const lines = read(path.join(DOCKER, file)).split('\n')
    const start = lines.findIndex((l) => l === `  ${name}:`)
    expect(start, `${name} in ${file}`).toBeGreaterThanOrEqual(0)
    const end = lines.findIndex((l, i) => i > start && /^ {0,2}[a-z]/.test(l))
    return lines.slice(start, end === -1 ? undefined : end).join('\n')
  }

  it('production compose hands both services the operator\'s secrets, with no default', () => {
    for (const name of SECRETS) {
      for (const svc of ['app', 'kamailio']) {
        expect(service('docker-compose.yml', svc), `${svc} ${name}`).toContain(`${name}=\${${name}:-}`)
      }
    }
    expect(service('docker-compose.yml', 'app')).toContain('SIP_EDGE_CONTROL_URL=${SIP_EDGE_CONTROL_URL:-http://kamailio:5070}')
    expect(service('docker-compose.yml', 'kamailio')).toContain('SIP_EDGE_APP_URL=${SIP_EDGE_APP_URL:-http://app:3000}')
  })

  it('production compose starts the edge only after a preflight has judged both secrets', () => {
    const preflight = service('docker-compose.yml', 'secrets-preflight-sip-edge')
    for (const name of SECRETS) expect(preflight).toContain(`${name}=\${${name}:-}`)
    expect(service('docker-compose.yml', 'kamailio')).toMatch(
      /secrets-preflight-sip-edge:\s*\n\s*condition: service_completed_successfully/,
    )
  })

  it('the dev and e2e compose files wire the edge the same way', () => {
    const kamailio = service('docker-compose.dev.yml', 'kamailio')
    for (const name of [...SECRETS, 'SIP_EDGE_APP_URL']) expect(kamailio).toContain(`- ${name}=`)
    const overlay = read(path.join(DOCKER, 'tests/telephony/docker-compose.carrier.yml'))
    for (const name of SECRETS) {
      expect(overlay.match(new RegExp(`- ${name}=\\$\\{${name}:\\?`, 'g')), name).toHaveLength(2)
    }
    expect(overlay).toContain('SIP_EDGE_APP_URL=http://app:3000')
    expect(overlay).toContain('SIP_EDGE_CONTROL_URL=http://kamailio:5070')
  })

  it('Ansible renders the same two secrets to the app and to the edge', () => {
    const worker = read(path.join(ANSIBLE, 'templates/env/_worker-required-env.j2'))
    const edge = read(path.join(ANSIBLE, 'roles/kamailio/templates/env/kamailio.j2'))
    for (const template of [worker, edge]) {
      expect(template).toContain('SIP_TRUNK_HEADER_SECRET={{ sip_trunk_header_secret')
      expect(template).toContain('SIP_EDGE_TOKEN={{ sip_edge_token')
    }
    expect(worker).toContain("SIP_EDGE_CONTROL_URL={{ sip_edge_control_url | default('http://kamailio:5070') }}")
    expect(edge).toContain("SIP_EDGE_APP_URL={{ sip_edge_app_url | default('http://app:3000') }}")
    expect(read(path.join(ANSIBLE, 'roles/kamailio/templates/compose/kamailio.j2'))).toMatch(/env_file:\s*\n\s*- \.env\.kamailio/)
  })

  it('no second source of carriers is left: SIP_CARRIER_SOURCES and kamailio_carrier_sources are gone', () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((entry) => {
        if (entry === 'node_modules' || entry === '.git' || entry === 'tests' || entry === 'secrets') return []
        const full = path.join(dir, entry)
        return statSync(full).isDirectory() ? walk(full) : [full]
      })
    const mentions = walk(DEPLOY)
      .concat(path.join(DEPLOY, '../.env.example'))
      .filter((file) => /SIP_CARRIER_SOURCES|kamailio_carrier_sources/.test(read(file)))
      .map((file) => path.relative(DEPLOY, file))
    // preflight.yml names the retired variable to refuse a vars file that still sets it.
    expect(mentions).toEqual(['ansible/playbooks/preflight.yml'])
  })
})

describe('no reverse proxy serves the app\'s internal routes (#3240)', () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      if (entry === 'node_modules' || entry === '.git' || entry === 'tests' || entry === 'scripts') return []
      const full = path.join(dir, entry)
      return statSync(full).isDirectory() ? walk(full) : [full]
    })
  const caddyConfigs = walk(DEPLOY).filter((f) => /(?:Caddyfile[^/]*|caddy\.j2)$/.test(f))
  /** Top-level blocks that proxy to the app, by the unindented lines that open and close them */
  const appSites = caddyConfigs.flatMap((file) =>
    (read(file).match(/^\S[^\n]*\{\n(?:(?:[ \t][^\n]*|\{%[^\n]*|#[^\n]*)?\n)*?\}/gm) ?? [])
      .filter((block) => /reverse_proxy app:3000/.test(block))
      .map((block) => [`${path.relative(DEPLOY, file)} ${block.split('\n')[0]}`, block] as const),
  )

  it('finds the sites that proxy to the app (the scan is not vacuous)', () => {
    const proxied = caddyConfigs.reduce((n, f) => n + (code(read(f)).match(/reverse_proxy app:3000/g)?.length ?? 0), 0)
    const inSites = appSites.reduce((n, [, block]) => n + (code(block).match(/reverse_proxy app:3000/g)?.length ?? 0), 0)
    expect(inSites).toBe(proxied)
    expect(appSites.length).toBeGreaterThanOrEqual(7)
  })

  // asterisk-call.e2e.ts also asks a real Caddy, running deploy/docker/Caddyfile.
  it.each(appSites)('%s answers /internal itself with 404', (_site, block) => {
    expect(normalise(block)).toContain('handle /internal* { respond 404 }')
  })
})

describe('the PBX identifies the trunk by header, never by source address', () => {
  const pjsip = read(path.join(DOCKER, 'asterisk-config/pjsip.conf'))

  it('has no ip identifier — the source is always the edge', () => {
    const order = pjsip.match(/^endpoint_identifier_order\s*=\s*(.+)$/m)?.[1].split(',').map((s) => s.trim())
    expect(order).toEqual(['username', 'header'])
  })

  it('the edge writes the header the provider matches on, with the same trunk id and secret', () => {
    // asterisk.ts writes `match_header: <header>: <trunk id>.<SIP_TRUNK_HEADER_SECRET>`
    // (asterisk-trunk-provisioning.test.ts); the edge takes the id from the list the app serves.
    expect(CONFIGS.docker).toContain(STAMP)
    expect(TRUNK_HEADER).toBe('X-Llamenos-Trunk')
  })
})

describe('Asterisk\'s SIP listeners are reachable from the edge alone', () => {
  /** UDP/TCP 5060 and TLS 5061 carry SIP into Asterisk; 8089 carried SIP over WSS until #3579 and stays refused */
  const SIP_PORTS = [5060, 5061, 8089]

  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      const full = path.join(dir, entry)
      if (entry === 'node_modules' || entry === '.git') return []
      return statSync(full).isDirectory() ? walk(full) : [full]
    })

  /** The text of one service in a compose file or template, by its two-space-indented key */
  function serviceBlock(text: string, service: string): string | null {
    const lines = text.split('\n')
    const start = lines.findIndex((l) => l === `  ${service}:`)
    if (start === -1) return null
    const end = lines.findIndex((l, i) => i > start && /^ {0,2}\S/.test(l) && !l.startsWith('  #'))
    return lines.slice(start, end === -1 ? undefined : end).join('\n')
  }

  /** Container-side port specs of a service's `ports:` list: a number or an inclusive range */
  function publishedContainerPorts(block: string): Array<[number, number]> {
    const ports: Array<[number, number]> = []
    const lines = block.split('\n')
    const at = lines.findIndex((l) => /^ {4}ports:/.test(l))
    if (at === -1) return ports
    for (const line of lines.slice(at + 1)) {
      if (!/^ {6}- /.test(line) && !/^\s*#/.test(line) && line.trim() !== '') break
      const item = line.match(/^ {6}- (?:(["'])(.*?)\1|([^\s#]+))/)
      const spec = item?.[2] ?? item?.[3]
      if (!spec) continue
      // `${VAR:-default}` and `{{ jinja }}` are placeholders; the container side is always literal.
      const container = spec.replace(/\$\{[^}]*\}/g, 'X').replace(/\{\{[^}]*\}\}/g, 'X').split('/')[0].split(':').pop() ?? ''
      const range = container.match(/^(\d+)(?:-(\d+))?$/)
      if (!range) throw new Error(`the container side of port mapping "${spec}" is not a literal port or range`)
      ports.push([Number(range[1]), Number(range[2] ?? range[1])])
    }
    return ports
  }

  const files = walk(DEPLOY).filter((f) => /(?:docker-compose[^/]*\.ya?ml|\.j2)$/.test(f))
  const withAsterisk = files.flatMap((f) => {
    const block = serviceBlock(read(f), 'asterisk')
    return block ? [{ file: path.relative(DEPLOY, f), block }] : []
  })

  it('finds the asterisk service in the compose files and the Ansible template (the scan is not vacuous)', () => {
    const names = withAsterisk.map((x) => x.file)
    for (const expected of [
      'docker/docker-compose.yml',
      'docker/docker-compose.dev.yml',
      'ansible/roles/llamenos-asterisk/templates/compose/asterisk.j2',
    ]) {
      expect(names).toContain(expected)
    }
    // …and it sees a published port where there is one: production publishes RTP.
    const prod = withAsterisk.find((x) => x.file === 'docker/docker-compose.yml')
    expect(publishedContainerPorts(prod?.block ?? '')).toContainEqual([10000, 10199])
  })

  it.each(withAsterisk.map((x) => [x.file, x.block] as const))('%s publishes none of 5060, 5061', (_file, block) => {
    for (const [low, high] of publishedContainerPorts(block)) {
      for (const sip of SIP_PORTS) {
        expect(sip >= low && sip <= high, `a published container port range ${low}-${high} covers SIP port ${sip}`).toBe(false)
      }
    }
    // Host networking publishes everything.
    expect(block).not.toMatch(/^\s*network_mode:\s*["']?host/m)
  })
})

describe.each(Object.entries(CONFIGS))('%s Kamailio config: a client registers on verified TLS and nowhere else (#3147)', (_name, cfg) => {
  it('refuses a REGISTER that did not arrive on TLS with 403, from any source, before it is stamped or relayed', () => {
    expect(normalise(routeBody(cfg, 'route[PLAINREGISTER]'))).toBe(
      'if (is_method("REGISTER") && $pr != "tls") { xlog("L_WARN", "refused a plaintext REGISTER: clients register on TLS only\\n"); sl_send_reply("403", "Forbidden"); exit; }',
    )
  })

  it('judges it right after the sanity check and before the carrier gate', () => {
    const reqinit = routeBody(cfg, 'route[REQINIT]')
    const refusal = reqinit.indexOf('route(PLAINREGISTER);')
    expect(refusal, 'REQINIT calls route(PLAINREGISTER)').toBeGreaterThanOrEqual(0)
    expect(refusal).toBeGreaterThan(reqinit.indexOf('sanity_check('))
    expect(refusal).toBeLessThan(reqinit.indexOf('route(CARRIER);'))
  })
})

describe('the docker config and the Ansible template refuse a plaintext REGISTER the same way', () => {
  it('route[PLAINREGISTER] is the same policy in both', () => {
    expect(normalise(routeBody(CONFIGS.docker, 'route[PLAINREGISTER]'))).toBe(normalise(routeBody(CONFIGS.ansible, 'route[PLAINREGISTER]')))
  })
})

describe('docs never tell an operator to name the edge as the carrier', () => {
  it('no operator-facing text lists the edge, or any proxy, as inboundMatch', () => {
    const files = [
      path.join(DOCKER, 'tests/telephony/README.md'),
      path.join(DEPLOY, '../.env.example'),
      path.join(DEPLOY, '../docs/deployment/first-deploy.md'),
      path.join(DEPLOY, '../docs/protocol/rest/provider-setup.md'),
      path.join(ANSIBLE, 'vars.example.yml'),
    ]
    for (const file of files) {
      const lines = read(file).split('\n')
      lines.forEach((line, i) => {
        // The edge named next to inboundMatch is only ever a refusal ("never", "not").
        if (/inboundMatch/.test(line) && /\b(kamailio|edge)\b/i.test(line)) {
          expect(line, `${path.basename(file)}:${i + 1}`).toMatch(/\b(never|not|refus\w+|no longer)\b/i)
        }
      })
    }
  })
})

describe('kamailio-entrypoint.sh refuses to start an edge that cannot be trusted', () => {
  const entrypoint = read(path.join(DOCKER, 'kamailio/kamailio-entrypoint.sh'))
  /** Only that section, run in isolation: no openssl, no kamailio */
  const section = entrypoint.slice(
    entrypoint.indexOf('# ── The carrier list and the trunk header'),
    entrypoint.indexOf("# The image's own command"),
  )
  const good = {
    SIP_TRUNK_HEADER_SECRET: randomBytes(32).toString('hex'),
    SIP_EDGE_TOKEN: randomBytes(32).toString('hex'),
    SIP_EDGE_APP_URL: 'http://app:3000',
  }
  const run = (env: Record<string, string>) =>
    spawnSync('sh', ['-c', `set -eu\n${section}`], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } })

  it('starts with both secrets and the app URL', () => {
    expect(section.length).toBeGreaterThan(200)
    expect(run(good).status).toBe(0)
  })

  it.each([
    ['SIP_TRUNK_HEADER_SECRET', ''],
    ['SIP_TRUNK_HEADER_SECRET', 'trunk'],
    ['SIP_TRUNK_HEADER_SECRET', `${'a1b2'.repeat(10)}"x`],
    ['SIP_EDGE_TOKEN', ''],
    ['SIP_EDGE_TOKEN', 'short'],
    ['SIP_EDGE_APP_URL', ''],
    ['SIP_EDGE_APP_URL', 'app:3000'],
    ['SIP_EDGE_APP_URL', 'http://app:3000/'],
  ])('does not start when %s is %j, and says which', (name, value) => {
    const out = run({ ...good, [name]: value })
    expect(out.status).toBe(1)
    expect(out.stderr).toContain(name)
    // The value is never printed.
    if (value.length > 8 && name !== 'SIP_EDGE_APP_URL') expect(out.stderr).not.toContain(value)
  })
})

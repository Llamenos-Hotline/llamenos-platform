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
 *   3. a request from a carrier address is stamped `X-Llamenos-Trunk: trunk`;
 *   4. Asterisk identifies the trunk by that header, never by source address;
 *   5. the header is believable only because Asterisk's SIP listeners are
 *      reachable from the edge alone: nothing may publish them;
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
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
    const writes = cfg.match(/append_hf\("X-Llamenos-Trunk[^)]*\)/gi) ?? []
    expect(writes).toEqual([`append_hf("${TRUNK_HEADER}: trunk\\r\\n")`])
    // …and nothing else writes a header of that name another way.
    expect(cfg.match(/insert_hf|add_hf|\$hdr\(X-Llamenos/gi) ?? []).toEqual([])
    expect(routeBody(cfg, 'route[CARRIER]')).toContain(`append_hf("${TRUNK_HEADER}: trunk\\r\\n");`)
  })

  it('stamps only a source in the carrier address table, and refuses every other initial request on 5060', () => {
    const body = normalise(routeBody(cfg, 'route[CARRIER]'))
    // In order: clients (TLS) pass unstamped, the PBX passes unstamped, a
    // carrier is stamped, an in-dialog request from anyone else passes UNSTAMPED
    // (to the dialog check, which relays it only for a dialog the edge recorded),
    // and any other initial request is refused and not relayed.
    expect(body).toMatch(
      /^if \(\$pr == "tls"\) \{ return; \} if \(ds_is_from_list\("1"\)\) \{ return; \} if \(allow_source_address\("1"\)\) \{ append_hf\("X-Llamenos-Trunk: trunk\\r\\n"\); return; \} if \(has_totag\(\)\) \{ return; \} xlog\([^)]*\); sl_send_reply\("403", "Forbidden"\); exit;$/,
    )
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

  it('loads permissions and reads the carrier table from the file the edge renders', () => {
    expect(cfg).toContain('loadmodule "permissions.so"')
    expect(cfg).toContain('modparam("permissions", "address_file", "/etc/kamailio/carrier-addresses.list")')
  })
})

describe('the docker config and the Ansible template agree', () => {
  it('route[CARRIER] is the same policy in both', () => {
    expect(normalise(routeBody(CONFIGS.docker, 'route[CARRIER]'))).toBe(normalise(routeBody(CONFIGS.ansible, 'route[CARRIER]')))
  })

  it('both load the dialog module with the same parameters', () => {
    const dialog = (cfg: string) => cfg.match(/(?:loadmodule "dialog\.so"|modparam\("dialog"[^)]*\))/g)
    expect(dialog(CONFIGS.docker)).toEqual(dialog(CONFIGS.ansible))
    expect(dialog(CONFIGS.docker)).toHaveLength(2)
  })

  it('both strip first and gate inside REQINIT, with the same permissions parameters', () => {
    const permissions = (cfg: string) => cfg.match(/(?:loadmodule "permissions\.so"|modparam\("permissions"[^)]*\))/g)
    expect(permissions(CONFIGS.docker)).toEqual(permissions(CONFIGS.ansible))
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

describe('the carrier address table reaches the edge', () => {
  it('the docker entrypoint renders it from SIP_CARRIER_SOURCES into the file the config reads', () => {
    const entrypoint = read(path.join(DOCKER, 'kamailio/kamailio-entrypoint.sh'))
    expect(entrypoint).toContain('carrier_list=/etc/kamailio/carrier-addresses.list')
    expect(entrypoint).toContain('SIP_CARRIER_SOURCES')
  })

  it('both docker compose files hand the edge SIP_CARRIER_SOURCES, empty by default (no carrier accepted)', () => {
    for (const file of ['docker-compose.yml', 'docker-compose.dev.yml']) {
      expect(read(path.join(DOCKER, file)), file).toContain('- SIP_CARRIER_SOURCES=${SIP_CARRIER_SOURCES:-}')
    }
  })

  it('the Ansible role renders the table, mounts it where the config reads it, and defaults to none', () => {
    const role = path.join(ANSIBLE, 'roles/kamailio')
    expect(read(path.join(role, 'defaults/main.yml'))).toMatch(/^kamailio_carrier_sources: \[\]$/m)
    expect(read(path.join(role, 'tasks/main.yml'))).toContain('dest: "{{ app_dir }}/services/kamailio/config/carrier-addresses.list"')
    expect(read(path.join(role, 'templates/compose/kamailio.j2'))).toContain(
      './config/carrier-addresses.list:/etc/kamailio/carrier-addresses.list:ro',
    )
    expect(read(path.join(role, 'templates/carrier-addresses.list.j2'))).toContain('1 {{ source.split(\'/\')[0] }}')
  })
})

describe('the PBX identifies the trunk by header, never by source address', () => {
  const pjsip = read(path.join(DOCKER, 'asterisk-config/pjsip.conf'))

  it('has no ip identifier — the source is always the edge', () => {
    const order = pjsip.match(/^endpoint_identifier_order\s*=\s*(.+)$/m)?.[1].split(',').map((s) => s.trim())
    expect(order).toEqual(['username', 'header'])
  })

  it('the edge writes the header and value the provider matches on', () => {
    // asterisk.ts matches `${TRUNK_HEADER}: trunk`; the configs stamp the same.
    expect(CONFIGS.docker).toContain(`append_hf("${TRUNK_HEADER}: trunk\\r\\n")`)
    expect(TRUNK_HEADER).toBe('X-Llamenos-Trunk')
  })
})

describe('Asterisk\'s SIP listeners are reachable from the edge alone', () => {
  /** Container ports that carry SIP into Asterisk: UDP/TCP 5060 and TLS 5061 (there is no WSS, and nothing on 8089, #3147) */
  const SIP_PORTS = [5060, 5061]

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

describe('kamailio-entrypoint.sh renders the carrier table', () => {
  const entrypoint = read(path.join(DOCKER, 'kamailio/kamailio-entrypoint.sh'))
  /** Only the carrier section, run in isolation: no openssl, no kamailio */
  const section = entrypoint.slice(
    entrypoint.indexOf('# ── Carrier sources'),
    entrypoint.indexOf("# The image's own command"),
  )

  function render(sources: string | undefined, hosts: Record<string, string> = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), 'carrier-sources-'))
    const bin = path.join(dir, 'bin')
    mkdirSync(bin)
    // A getent that answers from the table the test gives it.
    const table = Object.entries(hosts).map(([h, ip]) => `${h}) echo "${ip} STREAM ${h}";;`).join('\n')
    writeFileSync(path.join(bin, 'getent'), `#!/bin/sh\ncase "$2" in\n${table}\nesac\n`)
    chmodSync(path.join(bin, 'getent'), 0o755)
    const list = path.join(dir, 'carrier-addresses.list')
    const script = [
      'set -eu',
      'pbx_host=kamailio; edge_host=sip.example.org',
      section.replace('/etc/kamailio/carrier-addresses.list', list),
    ].join('\n')
    const result = spawnSync('sh', ['-c', script], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, ...(sources === undefined ? {} : { SIP_CARRIER_SOURCES: sources }) },
    })
    let rows: string[] = []
    try {
      rows = read(list).split('\n').filter((l) => l && !l.startsWith('#'))
    } catch {
      /* not written: the script stopped */
    }
    return { status: result.status, stderr: result.stderr, rows }
  }

  it('renders addresses, CIDRs and resolved hostnames as group-1 rows; an empty list accepts nobody', () => {
    expect(render(undefined).rows).toEqual([])
    expect(render('').rows).toEqual([])
    const out = render('203.0.113.7, 198.51.100.0/24 sip.carrier.example', { 'sip.carrier.example': '192.0.2.50' })
    expect(out.status).toBe(0)
    expect(out.rows).toEqual(['1 203.0.113.7 32 0 carrier', '1 198.51.100.0 24 0 carrier', '1 192.0.2.50 32 0 carrier'])
  })

  it('skips a hostname that does not resolve, rather than take the client edge down with it', () => {
    const out = render('203.0.113.7 gone.carrier.example')
    expect(out.status).toBe(0)
    expect(out.rows).toEqual(['1 203.0.113.7 32 0 carrier'])
    expect(out.stderr).toContain("carrier host 'gone.carrier.example' does not resolve")
  })

  it.each([
    ['0.0.0.0/0', 'prefix length must be 8-32'],
    ['10.0.0.0/7', 'prefix length must be 8-32'],
    ['10.0.0.0/33', 'prefix length must be 8-32'],
    ['10.0.0.0/x', 'bad prefix length'],
    ['0.0.0.0', 'not a carrier address'],
    ['127.0.0.1', 'not a carrier address'],
    ['256.1.1.1', 'neither an IPv4 address nor a hostname'],
    ['kamailio', 'names the edge or the PBX'],
    ['sip.example.org', 'names the edge or the PBX'],
    ['asterisk', 'names the edge or the PBX'],
    ['localhost', 'names the edge or the PBX'],
    ['bad host!', 'neither an IPv4 address nor a hostname'],
    ['evil.example/24', 'a CIDR must be an IPv4 network'],
  ])('refuses %s and does not start', (source, reason) => {
    const out = render(`203.0.113.7 ${source}`.replace(' bad host!', ' bad!host'), { 'evil.example': '192.0.2.9' })
    expect(out.status).toBe(1)
    expect(out.stderr).toContain(reason)
    expect(out.rows).toEqual([])
  })

  it('refuses a hostname that resolves to a loopback address', () => {
    const out = render('sneaky.example', { 'sneaky.example': '127.0.0.1' })
    expect(out.status).toBe(1)
    expect(out.stderr).toContain('resolves to 127.0.0.1')
  })
})

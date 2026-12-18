/**
 * The SIP edge must never advertise a wildcard, and must be able to route a
 * PBX request back to a client registered through it (#3013).
 *
 * Both defects were invisible to everything that looked at the edge:
 *
 *   * `listen=tls:0.0.0.0:5061` with no `advertise` makes Kamailio write
 *     `0.0.0.0:5061` into Record-Route (and Path). A client then addresses its
 *     ACK/BYE to its own loopback, TLS verification fails, and no dialog
 *     completes. The listener "works": OPTIONS and REGISTER both pass.
 *   * with no Path, the PBX addresses an INVITE for a registered client to the
 *     edge as an ordinary request, and the edge dispatched it straight back to
 *     the PBX ("extension not found in context 'from-trunk'").
 *
 * kamailio-edge.e2e.ts measures both against a real stack. It needs Docker and
 * runs from a script, so these pin the same facts at the source: every
 * listener carries an advertise address, the Path is added and honoured, and
 * the registrar keeps it. A config edit that drops one fails here at unit time.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const DOCKER = path.resolve(__dirname, '../..')
const ANSIBLE = path.resolve(__dirname, '../../../ansible')
const WORKER = path.resolve(__dirname, '../../../../apps/worker')
const read = (p: string) => readFileSync(p, 'utf8')

/** Config text without comment lines, so an explanatory comment cannot satisfy or trip a check. */
const code = (text: string) =>
  text
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n')

describe('docker Kamailio: listeners are rendered with an advertise address', () => {
  const cfg = code(read(path.join(DOCKER, 'kamailio/kamailio.cfg')))
  const entrypoint = read(path.join(DOCKER, 'kamailio/kamailio-entrypoint.sh'))

  it('declares no listener of its own — the rendered include does', () => {
    expect(cfg).not.toMatch(/^\s*listen\s*=/m)
    expect(cfg).toContain('include_file "/etc/kamailio/listen.cfg"')
  })

  it('renders udp, tcp and tls, each with an advertise address, into the file the cfg includes', () => {
    for (const proto of ['udp', 'tcp', 'tls']) {
      expect(entrypoint).toMatch(new RegExp(`echo "listen=${proto}:0\\.0\\.0\\.0:\\d+ advertise \\$\\{`))
    }
    // …and the control listener the app asks for a carrier reload on.
    expect(entrypoint).toContain('echo "listen=tcp:0.0.0.0:5070 advertise ${pbx_host}:5070"')
    expect(entrypoint).toContain('>/etc/kamailio/listen.cfg')
  })

  it('refuses to start rather than advertise a wildcard or nothing', () => {
    expect(entrypoint).toMatch(/0\.0\.0\.0\*[^\n]*exit 1/)
  })

  it('aliases the advertised names, so a Route naming them is "myself"', () => {
    expect(entrypoint).toContain('echo "alias=${edge_host}"')
    expect(entrypoint).toContain('echo "alias=${pbx_host}"')
  })

  it('both compose files hand the entrypoint the advertise settings', () => {
    for (const file of ['docker-compose.yml', 'docker-compose.dev.yml']) {
      const compose = read(path.join(DOCKER, file))
      expect(compose, file).toContain('SIP_EDGE_ADVERTISE=')
      expect(compose, file).toContain('SIP_EDGE_TLS_PUBLISHED_PORT=${SIPS_PORT:-5061}')
      expect(compose, file).toContain('SIP_PBX_ADVERTISE=')
    }
  })
})

describe('Ansible Kamailio: every listener advertises', () => {
  const cfg = code(read(path.join(ANSIBLE, 'roles/kamailio/templates/kamailio.cfg.j2')))
  const defaults = read(path.join(ANSIBLE, 'roles/kamailio/defaults/main.yml'))

  it('puts an advertise address on every listen line', () => {
    const listens = cfg.split('\n').filter((line) => /^\s*listen\s*=/.test(line))
    // UDP, TCP, TLS, and the control listener (tcp 5070).
    expect(listens.length).toBe(4)
    for (const line of listens) expect(line, line).toMatch(/\sadvertise\s+\{\{/)
  })

  it('declares both advertise settings, with no wildcard default', () => {
    expect(defaults).toMatch(/^kamailio_edge_advertise_host:/m)
    expect(defaults).toMatch(/^kamailio_pbx_advertise_host:/m)
    expect(defaults).not.toMatch(/^kamailio_(edge|pbx)_advertise_host:\s*["']?0\.0\.0\.0/m)
  })
})

describe.each([
  ['docker', () => code(read(path.join(DOCKER, 'kamailio/kamailio.cfg')))],
  ['ansible', () => code(read(path.join(ANSIBLE, 'roles/kamailio/templates/kamailio.cfg.j2')))],
])('%s Kamailio: the way back to a registered client', (_name, load) => {
  const cfg = load()

  it('puts itself on the Path of a REGISTER and says so (RFC 3327)', () => {
    expect(cfg).toContain('loadmodule "path.so"')
    expect(cfg).toMatch(/modparam\("path",\s*"use_received",\s*1\)/)
    expect(cfg).toContain('add_path_received()')
    // Only OUR Path: one a client wrote would be stored and replayed as a Route.
    expect(cfg.indexOf('remove_hf("Path")')).toBeGreaterThan(-1)
    expect(cfg.indexOf('remove_hf("Path")')).toBeLessThan(cfg.indexOf('add_path_received()'))
    // Asterisk refuses a Path-bearing REGISTER whose proxy did not declare it.
    expect(cfg).toContain('append_hf("Supported: path\\r\\n")')
    expect(cfg).toContain('append_hf("Require: path\\r\\n")')
  })

  it('relays a PBX request to the client instead of dispatching it back, and only for the PBX', () => {
    // The destination Path's `received` sets is honoured from the PBX alone, and
    // only for an initial request: a client could otherwise name any address in
    // a Route it sends. A request inside a dialog is addressed by its request-URI
    // whoever sent it (sip-carrier-auth.test.ts pins that: the dialog check).
    expect(cfg).toMatch(/if \(ds_is_from_list\("1"\)\) \{\s*loose_route\(\);\s*if \(\$du == \$null\) \{/)
    expect(cfg).toMatch(/if \(loose_route\(\)\) \{\s*\$du = \$null;\s*(?:route\(RELAY\);)/)
  })

  it('reaches a NATed client for the rest of the dialog', () => {
    expect(cfg).toContain('onreply_route[FROMCLIENT]')
    expect(cfg).toContain('t_on_reply("FROMCLIENT")')
  })
})

describe('docker Kamailio: a CANCEL is relayed, not swallowed by retransmission handling', () => {
  const cfg = code(read(path.join(DOCKER, 'kamailio/kamailio.cfg')))
  it('handles CANCEL before t_check_trans() can absorb it', () => {
    const cancel = cfg.indexOf('is_method("CANCEL")')
    const retransmit = cfg.indexOf('if (t_check_trans())', cfg.indexOf('!is_method("ACK")'))
    expect(cancel).toBeGreaterThan(-1)
    expect(cancel).toBeLessThan(retransmit)
  })
})

describe('the registrar keeps the Path', () => {
  const registrar = read(path.join(WORKER, 'telephony/registrar.ts'))
  it('provisions the AOR with support_path and leaves the contact the client\'s own', () => {
    expect(registrar).toContain("support_path: 'yes'")
    expect(registrar).toContain("rewrite_contact: 'no'")
  })
})

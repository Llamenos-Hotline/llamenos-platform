/**
 * What on the PBX takes SIP, and from whom (#3579).
 *
 * Asterisk's HTTP server (8088, ARI) also carries pjsip's WebSocket transport
 * when that module is loaded — a second way to send SIP to the PBX that no client
 * here uses. And on the Ansible path, where addresses are pinned, a pjsip `acl`
 * refuses SIP from every address of the internal network but the edge's.
 *
 * asterisk-call.e2e.ts measures both against a real Asterisk.
 */
import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const DOCKER = path.resolve(__dirname, '../..')
const ANSIBLE = path.resolve(__dirname, '../../../ansible')
const read = (p: string) => readFileSync(p, 'utf8')
/** Asterisk config without its `;` comments */
const settings = (text: string) => text.split('\n').map((l) => l.split(';')[0].trim()).filter(Boolean)

describe('no SIP over WebSocket', () => {
  const modules = settings(read(path.join(DOCKER, 'asterisk-config/modules.conf')))

  it('does not load pjsip\'s WebSocket transport, and keeps the HTTP WebSocket server ARI runs on', () => {
    expect(modules).toContain('noload = res_pjsip_transport_websocket.so')
    expect(modules.filter((l) => /noload\s*=\s*res_(http_websocket|ari)/.test(l))).toEqual([])
  })

  it('declares no ws or wss transport', () => {
    const dir = path.join(DOCKER, 'asterisk-config')
    const confs = readdirSync(dir).filter((f) => f.endsWith('.conf'))
    expect(confs).toContain('pjsip.conf')
    for (const file of confs) {
      expect(settings(read(path.join(dir, file))).filter((l) => /^protocol\s*=\s*wss?$/.test(l)), file).toEqual([])
    }
    expect(read(path.join(DOCKER, 'asterisk-entrypoint.sh'))).not.toContain('transport-wss')
  })
})

describe('the SIP ACL', () => {
  const entrypoint = read(path.join(DOCKER, 'asterisk-entrypoint.sh'))
  const section = entrypoint.slice(entrypoint.indexOf('# ── SIP ACL'), entrypoint.indexOf('# ── end SIP ACL'))

  function render(env: Record<string, string>) {
    const dir = mkdtempSync(path.join(tmpdir(), 'sip-acl-'))
    const out = spawnSync('sh', ['-c', `set -eu\npjsip_frag_dir=${dir}\n${section}`], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', ...env },
    })
    let fragment: string[] = []
    try {
      fragment = settings(read(path.join(dir, 'acl.conf')))
    } catch {
      /* not written: the script stopped */
    }
    return { status: out.status, stderr: out.stderr, fragment }
  }

  it('denies the internal network and then permits the edge in it (the last matching rule wins)', () => {
    const out = render({ SIP_ACL_INTERNAL_SUBNET: '172.30.255.0/24', SIP_ACL_EDGE_ADDRESS: '172.30.255.11' })
    expect(out.status, out.stderr).toBe(0)
    expect(out.fragment).toEqual(['[llamenos-edge-only]', 'type = acl', 'deny = 172.30.255.0/24', 'permit = 172.30.255.11/32'])
  })

  // Asterisk treats an #include glob that matches nothing as an error, and the
  // fragment directory is included by glob; an empty fragment must not add an ACL.
  it('writes no ACL where no addresses are declared', () => {
    const out = render({})
    expect(out.status, out.stderr).toBe(0)
    expect(out.fragment).toEqual([])
  })

  it.each([
    [{ SIP_ACL_INTERNAL_SUBNET: '172.30.255.0/24' }],
    [{ SIP_ACL_EDGE_ADDRESS: '172.30.255.11' }],
    [{ SIP_ACL_INTERNAL_SUBNET: '172.30.255.0/24', SIP_ACL_EDGE_ADDRESS: 'kamailio' }],
    [{ SIP_ACL_INTERNAL_SUBNET: 'everyone', SIP_ACL_EDGE_ADDRESS: '172.30.255.11' }],
  ])('does not start on half or malformed addresses %j', (env) => {
    const out = render(env as Record<string, string>)
    expect(out.status).toBe(1)
    expect(out.stderr).toContain('SIP_ACL')
  })

  it('is given the pinned addresses on the Ansible path', () => {
    const compose = read(path.join(ANSIBLE, 'roles/llamenos-asterisk/templates/compose/asterisk.j2'))
    expect(compose).toContain('- SIP_ACL_INTERNAL_SUBNET={{ llamenos_internal_subnet }}')
    expect(compose).toContain('- SIP_ACL_EDGE_ADDRESS={{ kamailio_internal_ip }}')
  })
})

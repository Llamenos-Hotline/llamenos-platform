/**
 * What the voice edge remembers and what it writes down (#3147, V-A of #2976 stage
 * 2; the edge threat items of #1173).
 *
 * A hotline's adversaries seize disks, backups and logs. So three things are
 * pinned at the source, in both deployment shapes (the docker config and the
 * Ansible template are separate files and drift apart):
 *
 *   1. REGISTRATION IS VOLATILE. The registrar is the PBX, on the encrypted host,
 *      and its contacts are memory-only; the edge is a relay and keeps no location
 *      table. No backup role names the PBX's persistent store, and the contact is
 *      in none of it.
 *   2. NO SOURCE ADDRESS IN A LOG. No Kamailio log statement prints where a request
 *      came from or where it is going, and no coturn command asks for the verbosity
 *      that does.
 *   3. THERE IS NO WSS EDGE (the other half is in sip-tls-wiring.test.ts).
 *
 * The e2e specs measure the same facts against a running stack
 * (tests/telephony/kamailio-edge.e2e.ts, kamailio-logs.e2e.ts,
 * kamailio-restart.e2e.ts); these need no Docker.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const DEPLOY = path.resolve(__dirname, '../../..')
const DOCKER = path.join(DEPLOY, 'docker')
const ANSIBLE = path.join(DEPLOY, 'ansible')
const read = (p: string) => readFileSync(p, 'utf8')

const withoutComments = (text: string, marker: string) =>
  text
    .split('\n')
    .filter((line) => !line.trim().startsWith(marker))
    .join('\n')

const KAMAILIO = {
  docker: withoutComments(read(path.join(DOCKER, 'kamailio/kamailio.cfg')), '#'),
  ansible: withoutComments(read(path.join(ANSIBLE, 'roles/kamailio/templates/kamailio.cfg.j2')), '#'),
} as const

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry)
    if (entry === 'node_modules' || entry === '.git') return []
    return statSync(full).isDirectory() ? walk(full) : [full]
  })

describe('registration state is volatile', () => {
  const sorcery = read(path.join(DOCKER, 'asterisk-config/sorcery.conf'))

  it('keeps every contact in memory, while the objects it hangs off persist in astdb', () => {
    const settings = Object.fromEntries(
      withoutComments(sorcery, ';')
        .split('\n')
        .map((l) => l.match(/^(\w+)\s*=\s*(.+)$/))
        .filter((m): m is RegExpMatchArray => m !== null)
        .map((m) => [m[1], m[2].trim()]),
    )
    expect(settings.contact).toBe('memory')
    // Endpoint, aor and auth are the persistent objects — what lets a client
    // re-register after a restart without being provisioned again.
    for (const type of ['auth', 'aor', 'endpoint']) expect(settings[type], type).toBe('astdb,llamenos-pjsip')
  })

  it.each(Object.entries(KAMAILIO))('the %s edge is a relay: no registrar, no location table, no database', (_name, cfg) => {
    for (const module of ['usrloc', 'registrar', 'db_mysql', 'db_postgres', 'db_sqlite', 'db_text', 'db_flatstore', 'p_usrloc', 'htable']) {
      if (module === 'htable') continue // the ansible pike ban table: in memory, keyed by source, expires in 300 s
      expect(cfg, `${module} is loaded`).not.toMatch(new RegExp(`loadmodule\\s+"${module}\\.so"`))
    }
    expect(cfg).not.toMatch(/db_url/)
    expect(cfg).not.toMatch(/db_mode/)
    expect(cfg).not.toMatch(/save\(\s*"location"/)
    expect(cfg).not.toMatch(/\blookup\(\s*"location"/)
  })

  it('the Ansible pike ban table is memory-only: no db_url, expires on its own', () => {
    expect(KAMAILIO.ansible).toMatch(/modparam\("htable", "htable", "ipban=>size=8;autoexpire=300"\)/)
  })

  it('the registrar is on the same host as the PBX: the edge dispatches to the PBX service and nowhere else', () => {
    // The registrar IS the PBX (it relays REGISTER to it), so where the PBX runs
    // is where registrations live — the encrypted host.
    const dispatcher = read(path.join(DOCKER, 'kamailio/dispatcher.list'))
    const targets = withoutComments(dispatcher, '#').split('\n').filter((l) => l.trim())
    expect(targets).toEqual(['1 sip:asterisk:5060 0 0'])

    const tasks = read(path.join(ANSIBLE, 'roles/kamailio/tasks/main.yml'))
    expect(tasks).toContain('Assert every dispatcher target is the PBX on this host')
    expect(tasks).toContain("asterisk_internal_ip | default('asterisk')")
  })

  it('no backup role reaches the PBX\'s persistent store', () => {
    const backupFiles = readdirSync(path.join(ANSIBLE, 'roles'))
      .filter((role) => role === 'backup' || role.startsWith('backup-'))
      .flatMap((role) => walk(path.join(ANSIBLE, 'roles', role)))
    expect(backupFiles.length, 'the scan found the backup roles').toBeGreaterThan(0)
    for (const file of backupFiles) {
      const text = read(file)
      expect(text, path.relative(DEPLOY, file)).not.toMatch(/astdb|asterisk-db|\/var\/lib\/asterisk|usrloc|\blocation table\b/i)
    }
    // The config archive is the services directory: compose projects and .env
    // files. The PBX's store is a named volume, outside it.
    const defaults = read(path.join(ANSIBLE, 'roles/backup-config/defaults/main.yml'))
    expect(defaults).toContain('- "{{ llamenos_services_dir }}"')
    const asterisk = read(path.join(ANSIBLE, 'roles/llamenos-asterisk/templates/compose/asterisk.j2'))
    expect(asterisk).toMatch(/^\s+- asterisk-db:\/var\/lib\/asterisk\/astdb$/m)
    expect(asterisk, 'astdb must be a named volume, never a bind mount under the services directory').not.toMatch(/-\s+\.\/[^\n]*:\/var\/lib\/asterisk\/astdb/)
  })
})

describe('no Kamailio log statement writes a source address', () => {
  // The variables that name where a request came from or is going: source and
  // destination address and port, the received/outbound address, From/To/Request
  // URIs (a client's Contact and AOR carry its address), and the destination set.
  const ADDRESSY = /\$(?:si|sp|siz|sas|Ri|Rp|RAi|rd|rp|ru|rU|du|dd|dp|fu|fd|tu|td|cu|ct|ci|pu|via|hdr\([^)]*\)|var\([^)]*\))\b|\$si:|\$sp\b/

  function xlogs(cfg: string): string[] {
    // Whole statements, so one spread over lines is read as one.
    return [...cfg.replace(/\n\s*/g, ' ').matchAll(/xlog\s*\((?:[^()"]|"(?:[^"\\]|\\.)*")*\)/g)].map((m) => m[0])
  }

  it.each(Object.entries(KAMAILIO))('%s: no xlog prints an address', (_name, cfg) => {
    const statements = xlogs(cfg)
    expect(statements.length, 'the scan found the log statements').toBeGreaterThan(3)
    for (const statement of statements) expect(statement).not.toMatch(ADDRESSY)
  })

  it('the instrument can fail: it flags the statements this change removed', () => {
    for (const bad of [
      'xlog("L_WARN", "refused $rm from $si:$sp: not the PBX\\n")',
      'xlog("L_ALERT","Banning IP $si\\n")',
      'xlog("L_INFO", "DISPATCH: $rm $ru -> $du (src: $si:$sp)\\n")',
    ]) {
      expect(bad).toMatch(ADDRESSY)
    }
  })

  it('the log level stays at INFO (2) or below, so the core and tls module do not narrate connections', () => {
    expect(KAMAILIO.docker).toMatch(/^debug=2$/m)
    expect(read(path.join(ANSIBLE, 'roles/kamailio/defaults/main.yml'))).toMatch(/^kamailio_log_level: 2\b/m)
    expect(KAMAILIO.docker).not.toMatch(/^debug=([3-9]|-?[1-9]\d)/m)
  })
})

describe('what the daemon itself writes is filtered of addresses', () => {
  // kamailio.cfg writes no address, but Kamailio's core and tls module do, at
  // WARNING/ERROR (measured: tcp_do_connect() and tls_h_read_f() carry the
  // client's address and port). The output goes through one sed expression, in
  // the docker entrypoint and in the Ansible compose template.
  const entrypoint = read(path.join(DOCKER, 'kamailio/kamailio-entrypoint.sh'))
  const compose = read(path.join(ANSIBLE, 'roles/kamailio/templates/compose/kamailio.j2'))
  const expressions = (text: string) => [...text.matchAll(/-e '(s\/[^\n]*?\/g)'/g)].map((m) => m[1])

  it('both deployment shapes filter with the same four expressions', () => {
    expect(expressions(entrypoint)).toHaveLength(4)
    expect(expressions(compose)).toEqual(expressions(entrypoint))
  })

  it('both keep Kamailio as PID 1 and send all of its output through the filter', () => {
    expect(entrypoint).toMatch(/exec kamailio [^\n]*>"\$log_fifo" 2>&1/)
    expect(compose).toMatch(/exec kamailio [^\n]*>\/tmp\/kamailio-log\.fifo 2>&1/)
  })

  it('replaces the addresses Kamailio logs and leaves the rest of the line alone', () => {
    const sed = (input: string) =>
      spawnSync('sed', ['-u', '-E', ...expressions(entrypoint).flatMap((e) => ['-e', e])], { input, encoding: 'utf8' }).stdout
    expect(sed('WARNING: <core> [core/tcp_main.c:1367]: tcp_do_connect(): 172.25.0.1:38680: could not find corresponding listening socket for 172.25.0.6, using default...\n')).toBe(
      'WARNING: <core> [core/tcp_main.c:1367]: tcp_do_connect(): <addr>:38680: could not find corresponding listening socket for <addr>, using default...\n',
    )
    expect(sed('ERROR: tls [tls_server.c:1336]: tls_h_read_f(): src addr: 203.0.113.9:54321\n')).toBe('ERROR: tls [tls_server.c:1336]: tls_h_read_f(): src addr: <addr>:54321\n')
    // The wildcard it binds and version numbers are not clients.
    expect(sed('udp: 0.0.0.0:5060 advertise kamailio:5060 (kamailio 5.7.1)\n')).toBe('udp: 0.0.0.0:5060 advertise kamailio:5060 (kamailio 5.7.1)\n')
  })

  describe('IPv6 client addresses', () => {
    const sed = (input: string) =>
      spawnSync('sed', ['-u', '-E', ...expressions(entrypoint).flatMap((e) => ['-e', e])], { input, encoding: 'utf8' }).stdout
    // The addresses a client on an IPv6 network is seen from, in every spelling
    // the daemon can print one: bracketed with a port, bare, compressed in the
    // middle, at the head or at the tail, link-local, loopback, IPv4-mapped.
    const clients: Array<[string, string]> = [
      ['bracketed with a port', '[2001:db8:85a3::8a2e:370:7334]:38680'],
      ['fully written out', '2001:0db8:85a3:0000:0000:8a2e:0370:7334'],
      ['compressed in the middle', '2001:db8::1'],
      ['compressed at the tail', 'fe80::'],
      ['loopback', '::1'],
      ['link-local', 'fe80::a00:27ff:fe4e:66a1'],
      ['uppercase', '2001:DB8::ABCD'],
      ['IPv4-mapped', '::ffff:203.0.113.9'],
    ]

    it.each(clients)('replaces a client address (%s)', (_name, address) => {
      for (const line of [
        `WARNING: <core> [core/tcp_main.c:1367]: tcp_do_connect(): ${address}: could not find corresponding listening socket\n`,
        `ERROR: tls [tls_server.c:1336]: tls_h_read_f(): src addr: ${address}\n`,
      ]) {
        const out = sed(line)
        expect(out).toContain('<addr>')
        // No hex group of the address survives.
        for (const group of address.replace(/[[\]]/g, '').replace(/:\d+$/, '').split(/[:.]/).filter((g) => g.length >= 3)) {
          expect(out.toLowerCase(), `${group} of ${address} survived`).not.toContain(group.toLowerCase())
        }
      }
    })

    it('takes a whole address-and-port token as Kamailio writes it, with no digit of it left over (measured live)', () => {
      expect(sed('ERROR: tls [tls_server.c:1323]: tls_h_read_f(): src addr: fd00:3789:1::3:33808\n')).toBe('ERROR: tls [tls_server.c:1323]: tls_h_read_f(): src addr: <addr>\n')
      expect(sed('ERROR: tls [tls_server.c:1326]: tls_h_read_f(): dst addr: fd00:3789:1::2:5061\n')).toBe('ERROR: tls [tls_server.c:1326]: tls_h_read_f(): dst addr: <addr>\n')
      expect(sed('src addr: 2001:db8:85a3:0:0:8a2e:370:73345 x\n')).toBe('src addr: <addr> x\n')
    })

    it('keeps the port and the rest of the line', () => {
      expect(sed('WARNING: <core> [core/tcp_main.c:1367]: tcp_do_connect(): [2001:db8::1]:38680: could not find corresponding listening socket for [2001:db8::6], using default...\n')).toBe(
        'WARNING: <core> [core/tcp_main.c:1367]: tcp_do_connect(): [<addr>]:38680: could not find corresponding listening socket for [<addr>], using default...\n',
      )
      expect(sed('ERROR: tls [tls_server.c:1336]: tls_h_read_f(): src addr: [fe80::1]:54321\n')).toBe('ERROR: tls [tls_server.c:1336]: tls_h_read_f(): src addr: [<addr>]:54321\n')
    })

    it('does not touch what an operator needs: the IPv6 wildcard, timestamps, source locations, ports, versions, MACs', () => {
      for (const line of [
        'tls: [::]:5061 advertise kamailio.example.org:5061\n',
        'udp: [::]:5060\n',
        '12:34:56 kamailio[1]: refused a plaintext REGISTER: clients register on TLS only\n',
        'Dec 17 18:44:51 WARNING: <core> [core/tcp_main.c:1367]: could not find corresponding listening socket\n',
        'ERROR: tls [tls_server.c:1336]: tls_h_read_f(): handshake failed (port 5061, kamailio 5.8.8)\n',
        'link 02:42:ac:11:00:02 up\n',
        'listening on 0.0.0.0:5060 and 0.0.0.0:5061\n',
      ]) {
        expect(sed(line)).toBe(line)
      }
    })

    it('the instrument can fail: without the IPv6 expression every address above survives', () => {
      const ipv4Only = (input: string) =>
        spawnSync('sed', ['-u', '-E', ...expressions(entrypoint).slice(0, 3).flatMap((e) => ['-e', e])], { input, encoding: 'utf8' }).stdout
      for (const [, address] of clients.filter(([name]) => name !== 'IPv4-mapped')) {
        expect(ipv4Only(`src addr: ${address}\n`)).toContain(address)
      }
    })
  })
})

describe('coturn keeps the log verbosity that holds no client address', () => {
  // Measured against the pinned image: at the default verbosity a successful
  // allocation, a refused one, a bad credential and malformed UDP/TCP write no
  // client address or port. --verbose/--Verbose log "New UDP endpoint: local addr
  // …, remote addr <client>", and --log-binding logs every STUN binding with it.
  const FORBIDDEN = /(?:^|\s)(?:--verbose|--Verbose|--log-binding|--debug|--syslog|-v|-V)(?:\s|=|$)/

  const files = [
    path.join(DOCKER, 'docker-compose.yml'),
    path.join(DOCKER, 'docker-compose.dev.yml'),
    path.join(ANSIBLE, 'roles/llamenos-coturn/templates/compose/coturn.j2'),
    path.join(ANSIBLE, 'roles/llamenos-coturn/templates/turnserver.conf.j2'),
  ]

  it.each(files.map((f) => [path.relative(DEPLOY, f), f] as const))('%s asks for no verbose, binding or debug logging', (_name, file) => {
    const text = withoutComments(read(file), '#')
    // Scope a compose file to its coturn service; the template files are all coturn.
    const scope = file.endsWith('.yml')
      ? (() => {
          const lines = text.split('\n')
          const start = lines.findIndex((l) => l === '  coturn:')
          const end = lines.findIndex((l, i) => i > start && /^ {0,2}\S/.test(l))
          return lines.slice(start, end === -1 ? undefined : end).join('\n')
        })()
      : text
    expect(scope.length, 'found the coturn definition').toBeGreaterThan(20)
    expect(scope).not.toMatch(FORBIDDEN)
    expect(scope).not.toMatch(/^\s*(?:verbose|Verbose|log-binding|debug|syslog)\s*$/m)
  })

  it('the instrument can fail', () => {
    expect('--no-cli --verbose --log-file=stdout').toMatch(FORBIDDEN)
    expect('--no-cli --log-binding').toMatch(FORBIDDEN)
    expect('--fingerprint --use-auth-secret --log-file=stdout').not.toMatch(FORBIDDEN)
  })
})

describe('the edge survives concurrent TLS handshakes (#3147)', () => {
  // Kamailio 5.7's tls module shares OpenSSL 3's thread-local state between its
  // workers: a burst of handshakes (every client re-registering after a PBX restart,
  // measured in kamailio-restart.e2e.ts) frees one block twice, a worker dies on
  // signal 6 or 11, Kamailio stops the others, and the container stays up serving
  // nothing — `restart: unless-stopped` never fires. Fixed in 5.8, behind
  // `tls_threads_mode`, which defaults to off.
  const IMAGES = [
    path.join(DOCKER, 'docker-compose.yml'),
    path.join(DOCKER, 'docker-compose.dev.yml'),
    path.join(ANSIBLE, 'roles/kamailio/defaults/main.yml'),
  ]

  it.each(IMAGES)('%s pins a Kamailio of 5.8 or later, by digest', (file) => {
    const refs = [...read(file).matchAll(/^\s*(?:image|kamailio_image):\s*(ghcr\.io\/kamailio\/kamailio:\S+)/gm)].map((m) => m[1])
    expect(refs.length, 'found no Kamailio image').toBeGreaterThan(0)
    for (const ref of refs) {
      const [, major, minor] = /:(\d+)\.(\d+)\.\d+-/.exec(ref) ?? []
      expect(Number(major) > 5 || (Number(major) === 5 && Number(minor) >= 8), `${ref} predates the OpenSSL 3 fix`).toBe(true)
      expect(ref, 'pinned by digest').toMatch(/@sha256:[0-9a-f]{64}/)
    }
  })

  it('the three pins are one image', () => {
    const refs = new Set(
      IMAGES.flatMap((file) => [...read(file).matchAll(/ghcr\.io\/kamailio\/kamailio:\S+@sha256:[0-9a-f]{64}/g)].map((m) => m[0])),
    )
    expect([...refs]).toHaveLength(1)
  })

  it.each(['docker', 'ansible'] as const)('the %s config clears OpenSSL\'s per-thread state in every worker', (shape) => {
    expect(KAMAILIO[shape]).toMatch(/^tls_threads_mode\s*=\s*2\s*$/m)
  })
})

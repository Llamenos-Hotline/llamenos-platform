/**
 * The FreeSWITCH the wire harness (run-freeswitch-wire.sh) runs against is an operator who
 * changed nothing (#3694).
 *
 * The harness proves the bridge's volunteer leg never receives the caller's number after
 * answer, whatever the SIP profile says. That proof is worth something only if the profile
 * it ran against really is the default one: a config that quietly set `send-display-update`
 * or `pass-callee-id` to false would pass the harness for the wrong reason. And the gateway
 * must be the one the bridge dials, or the harness would be ringing something else.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { ringEndpoint } from '../../../../sip-bridge/src/command-handler'

const HERE = __dirname
const config = readFileSync(path.join(HERE, 'freeswitch-wire', 'freeswitch.xml'), 'utf8')
/** The config with its XML comments removed, so what is asserted is what FreeSWITCH reads */
const live = config.replace(/<!--[\s\S]*?-->/g, '')
const script = readFileSync(path.join(HERE, 'run-freeswitch-wire.sh'), 'utf8')

describe('the wire harness FreeSWITCH is left at its defaults', () => {
  for (const param of ['send-display-update', 'pass-callee-id', 'allow-update', 'user-agent-string', 'cid-type', 'inbound-codec-negotiation']) {
    it(`does not set ${param}`, () => {
      expect(live).not.toContain(`name="${param}"`)
    })
  }

  it('does not set ignore_display_updates (or any channel variable) for the bridge: the leg must carry it itself', () => {
    expect(live).not.toMatch(/ignore_display_updates/)
    expect(live).not.toMatch(/<variable\b/)
    expect(live).not.toMatch(/application="(set|export)"/)
  })

  it('has the gateway the bridge dials', () => {
    const dialled = /^sofia\/gateway\/([^/]+)\//.exec(ringEndpoint('freeswitch', '15550101'))?.[1]
    expect(dialled).toBeDefined()
    expect(live).toContain(`<gateway name="${dialled}">`)
  })
})

describe('run-freeswitch-wire.sh', () => {
  it('pins both images by digest', () => {
    expect(script).toMatch(/^FS_IMAGE="[^"@]+@sha256:[0-9a-f]{64}"$/m)
    expect(script).toMatch(/^BUN_IMAGE="[^"]+@sha256:[0-9a-f]{64}"$/m)
  })

  it('uses only reserved 555-01xx numbers and no deployed host', () => {
    const harness = readFileSync(path.join(HERE, 'freeswitch-wire', 'display-update.wire.ts'), 'utf8')
    const numbers = [...harness.matchAll(/'(\d{7,15})'/g)].map((m) => m[1])
    expect(numbers.length).toBeGreaterThan(0)
    for (const n of numbers) expect(n, 'a real-looking number').toMatch(/^15550[1]\d{2}$/)
    expect(`${script}${harness}${config}`).not.toMatch(/https?:\/\/(?!worker\.invalid)/)
  })
})

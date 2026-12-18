import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const desktopSource = readFileSync(path.join(__dirname, 'desktop-sip.e2e.ts'), 'utf8')
const carrierDialplan = readFileSync(path.join(__dirname, 'carrier', 'extensions.conf'), 'utf8')

function desktopUnansweredPrefix(): string {
  const prefix = /^const UNANSWERED_PREFIX = '([^']+)'$/m.exec(desktopSource)?.[1]
  if (!prefix) throw new Error('desktop-sip.e2e.ts must declare UNANSWERED_PREFIX')
  return prefix
}

function ringForeverPatterns(): string[] {
  return [...carrierDialplan.matchAll(/^exten => (_\+[^,]+),1,NoOp\(Volunteer phone \$\{EXTEN\} ringing, nobody answers\)$/gm)]
    .flatMap((match) => match[1] ? [match[1]] : [])
}

describe('desktop SIP carrier ring-forever coverage', () => {
  it('reserves exactly the desktop UNANSWERED_PREFIX in the carrier dialplan', () => {
    expect(ringForeverPatterns()).toEqual([`_${desktopUnansweredPrefix()}X.`])
  })
})

import { describe, it, expect } from 'vitest'
import { scrubSecrets } from '../../orchestrator/src/scrub-secrets.js'
import { fakeFineGrainedPat, fakeInstallationToken, fakeJwt, fakeOperatorPat } from './fake-credentials.js'
import { throwawayPrivateKeyPem } from './pem-fixtures.js'

const PEM = throwawayPrivateKeyPem()
const TOKEN = fakeInstallationToken()

function assertClean(text: string, jwt?: string): void {
  expect(text).not.toContain(PEM)
  // Not just the whole PEM — any interior line of it is key material too.
  for (const line of PEM.split('\n')) {
    if (line.length > 20 && !line.startsWith('-----')) expect(text).not.toContain(line)
  }
  expect(text).not.toContain(TOKEN)
  if (jwt !== undefined) expect(text).not.toContain(jwt)
}

describe('scrubSecrets', () => {
  it('scrubs a PEM, a JWT and a token it was told about', () => {
    const jwt = fakeJwt()
    assertClean(scrubSecrets(`key=${PEM} jwt=${jwt} token=${TOKEN}`, [PEM, TOKEN]), jwt)
  })

  it('scrubs a token, a JWT and a PEM it was never told about, by shape alone', () => {
    const jwt = fakeJwt()
    assertClean(scrubSecrets(`leaked ${TOKEN} and ${jwt} and ${PEM}`), jwt)
  })

  it('scrubs a fine-grained PAT it was never told about, wherever it is embedded (#3896)', () => {
    const pat = fakeFineGrainedPat()
    expect(pat).toHaveLength(93)
    expect(scrubSecrets(`token=${pat} https://x:${pat}@github.com TOKEN_${pat}`))
      .toBe('token=[redacted] https://x:[redacted]@github.com TOKEN_[redacted]')
  })

  it.each(['TOKEN_', 'x', '9', 'GH_TOKEN=x_', '\\n'])('scrubs a short-prefix token glued to "%s" (#3896)', (before) => {
    for (const token of [TOKEN, fakeOperatorPat()]) {
      expect(scrubSecrets(`${before}${token} end`)).toBe(`${before}[redacted] end`)
    }
  })

  it('does not take an ordinary identifier ending in "gh" plus a letter for a token (#3896)', () => {
    const words = 'right_margin_container_width highs_and_lows_of_the_day weights_initialization_vector ' +
      'MAX_HEIGHT_OF_THE_CONTAINER laughs_internationalization_report insight_2026_quarterly_summary'
    expect(scrubSecrets(words)).toBe(words)
  })

  it('scrubs a PEM whose END marker a length cap cut off', () => {
    assertClean(scrubSecrets(`openssl choked on ${PEM.slice(0, PEM.length / 2)}`))
  })

  it('scrubs a known secret after its newlines were flattened', () => {
    const flat = PEM.replace(/\s+/g, ' ').trim()
    expect(scrubSecrets(`log: ${flat}`, [PEM])).not.toContain(flat)
  })

  it('does not redact ordinary prose just because a "secret" was short or empty', () => {
    expect(scrubSecrets('nothing to see here', ['', 'a', 'abc'])).toBe('nothing to see here')
  })
})

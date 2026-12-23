import { describe, expect, it } from 'vitest'
import { INVITE_CODE_LENGTH, buildInviteLink, normalizeInviteCode, parseInvite } from './invite-code'

const CODE = '3f2b8c1e-9a4d-4e6f-b1c2-7d8e9f0a1b2c'

describe('normalizeInviteCode', () => {
  it('accepts a code exactly as the server issues it', () => {
    expect(normalizeInviteCode(CODE)).toBe(CODE)
    expect(CODE).toHaveLength(INVITE_CODE_LENGTH)
  })

  it('trims surrounding whitespace and line breaks from a Signal/clipboard round trip', () => {
    expect(normalizeInviteCode(`  ${CODE}\n`)).toBe(CODE)
    expect(normalizeInviteCode(`\r\n\t${CODE}\r\n`)).toBe(CODE)
  })

  it('removes zero-width characters a messenger may insert', () => {
    expect(normalizeInviteCode(`\uFEFF${CODE}\u200B`)).toBe(CODE)
    expect(normalizeInviteCode(`${CODE.slice(0, 8)}\u200D${CODE.slice(8)}`)).toBe(CODE)
  })

  it('accepts the code case-insensitively and returns it lowercased', () => {
    expect(normalizeInviteCode(CODE.toUpperCase())).toBe(CODE)
    expect(normalizeInviteCode(`${CODE.slice(0, 4)}${CODE.slice(4).toUpperCase()}`)).toBe(CODE)
  })

  it('keeps the hyphens', () => {
    expect(normalizeInviteCode(CODE)?.split('-')).toHaveLength(5)
  })

  it('refuses anything that is not shaped like an invite code', () => {
    expect(normalizeInviteCode('')).toBeNull()
    expect(normalizeInviteCode('   \n')).toBeNull()
    expect(normalizeInviteCode('not-an-invite-code')).toBeNull()
    expect(normalizeInviteCode(CODE.replace(/-/g, ''))).toBeNull()
    expect(normalizeInviteCode(CODE.slice(0, -1))).toBeNull()
    expect(normalizeInviteCode(`${CODE}0`)).toBeNull()
    expect(normalizeInviteCode(CODE.replace('3', 'g'))).toBeNull()
  })

  it('never extracts a code from a link or surrounding text', () => {
    expect(normalizeInviteCode(`https://example.org/onboarding?code=${CODE}`)).toBeNull()
    expect(normalizeInviteCode(`Your invite code: ${CODE}`)).toBeNull()
  })
})

describe('parseInvite', () => {
  it('reads a bare code, with no hub', () => {
    expect(parseInvite(` ${CODE.toUpperCase()}\n`)).toEqual({ code: CODE, hubOrigin: null, anchor: null })
  })

  it('reads the code and the hub out of an invite link', () => {
    expect(parseInvite(`https://hub.example.org/onboarding?code=${CODE}`))
      .toEqual({ code: CODE, hubOrigin: 'https://hub.example.org', anchor: null })
    expect(parseInvite(`\nhttps://hub.example.org:8443/onboarding?code=${CODE.toUpperCase()}​`))
      .toEqual({ code: CODE, hubOrigin: 'https://hub.example.org:8443', anchor: null })
  })

  it('reads a llamenos://hub-invite deep link, which names no hub', () => {
    expect(parseInvite(`llamenos://hub-invite?code=${CODE}`)).toEqual({ code: CODE, hubOrigin: null, anchor: null })
    expect(parseInvite(`llamenos://hub-invite?token=${CODE}`)).toEqual({ code: CODE, hubOrigin: null, anchor: null })
  })

  it('refuses links that carry no well-formed code, and other schemes', () => {
    expect(parseInvite('https://hub.example.org/onboarding')).toBeNull()
    expect(parseInvite('https://hub.example.org/onboarding?code=nope')).toBeNull()
    expect(parseInvite(`llamenos://oauth/callback?code=${CODE}`)).toBeNull()
    expect(parseInvite(`llamenos://hub-invite/extra?code=${CODE}`)).toBeNull()
    expect(parseInvite(`javascript:alert(1)//?code=${CODE}`)).toBeNull()
    expect(parseInvite(`Your invite code: ${CODE}`)).toBeNull()
  })
})

describe('buildInviteLink', () => {
  it('points at the hub, not the webview origin', () => {
    expect(buildInviteLink(CODE, 'https://hub.example.org')).toBe(`https://hub.example.org/onboarding?code=${CODE}`)
  })

  it('carries the inviter\'s hub-chain anchor, which parseInvite reads back (#3133)', () => {
    const anchor = { hub: 'hub-1', seq: 7, hash: 'c'.repeat(64) }
    const link = buildInviteLink(CODE, 'https://hub.example.org', anchor)
    expect(link).toBe(`https://hub.example.org/onboarding?code=${CODE}&anchor=hub-1.7.${'c'.repeat(64)}`)
    expect(parseInvite(link)).toEqual({ code: CODE, hubOrigin: 'https://hub.example.org', anchor })
    expect(parseInvite(`llamenos://hub-invite?code=${CODE}&anchor=hub-1.7.${'c'.repeat(64)}`)?.anchor).toEqual(anchor)
  })

  it('refuses a link whose anchor is malformed, rather than redeeming it as a bare code (#3975)', () => {
    for (const bad of ['', 'hub-1.7', `Hub.7.${'c'.repeat(64)}`, `hub-1.0.${'c'.repeat(64)}`, `hub-1.7.${'C'.repeat(64)}`, `hub-1.7.${'c'.repeat(63)}`]) {
      expect(parseInvite(`https://hub.example.org/onboarding?code=${CODE}&anchor=${bad}`), bad).toBeNull()
      expect(parseInvite(`llamenos://hub-invite?code=${CODE}&anchor=${bad}`), bad).toBeNull()
    }
  })

  it('refuses a link that repeats its anchor, even when both copies are well formed (§5.7 step 1)', () => {
    const a = `hub-1.7.${'c'.repeat(64)}`
    const b = `hub-2.9.${'d'.repeat(64)}`
    for (const [first, second] of [[a, b], [a, a], [a, 'junk']]) {
      expect(parseInvite(`https://hub.example.org/onboarding?code=${CODE}&anchor=${first}&anchor=${second}`)).toBeNull()
      expect(parseInvite(`llamenos://hub-invite?code=${CODE}&anchor=${first}&anchor=${second}`)).toBeNull()
    }
  })

  it('round-trips through parseInvite', () => {
    expect(parseInvite(buildInviteLink(CODE, 'https://hub.example.org:8443')))
      .toEqual({ code: CODE, hubOrigin: 'https://hub.example.org:8443', anchor: null })
  })
})

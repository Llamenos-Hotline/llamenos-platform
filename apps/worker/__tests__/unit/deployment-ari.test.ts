import { describe, it, expect } from 'vitest'
import { ariAuthorization, deploymentAri, requireDeploymentAri } from '@worker/lib/deployment-ari'

const DECLARED = { ARI_REST_URL: 'http://asterisk:8088/ari', ARI_USERNAME: 'llamenos', ARI_PASSWORD: 'ari-pass' }

describe('deploymentAri (#1332)', () => {
  it('reads the three vars the sip-bridge reads', () => {
    expect(deploymentAri(DECLARED)).toEqual({ ariUrl: 'http://asterisk:8088/ari', ariUsername: 'llamenos', ariPassword: 'ari-pass' })
  })

  it.each([
    ['http://asterisk:8088/ari', 'http://asterisk:8088/ari'],
    ['http://asterisk:8088/ari/', 'http://asterisk:8088/ari'],
    ['http://asterisk:8088', 'http://asterisk:8088/ari'],
    ['https://pbx.example.org:8089/ari', 'https://pbx.example.org:8089/ari'],
    // the multi-host Ansible layout: a private address is ordinary, because the deployment declared it
    ['http://10.0.0.5:8088/ari', 'http://10.0.0.5:8088/ari'],
  ])('names the one ARI root for %s', (declared, root) => {
    expect(deploymentAri({ ...DECLARED, ARI_REST_URL: declared })?.ariUrl).toBe(root)
  })

  it.each(['ARI_REST_URL', 'ARI_USERNAME', 'ARI_PASSWORD'] as const)('is undeclared without %s', (name) => {
    expect(deploymentAri({ ...DECLARED, [name]: undefined })).toBeNull()
    expect(deploymentAri({ ...DECLARED, [name]: '' })).toBeNull()
  })

  it('surfaces a malformed declaration instead of treating the PBX as absent', () => {
    expect(() => deploymentAri({ ...DECLARED, ARI_REST_URL: 'not a url' })).toThrow('ARI_REST_URL')
    // the websocket the sip-bridge subscribes to is not the REST root
    expect(() => deploymentAri({ ...DECLARED, ARI_REST_URL: 'ws://asterisk:8088/ari/events' })).toThrow('HTTP')
  })

  it('requireDeploymentAri names every var a deploy must set', () => {
    expect(() => requireDeploymentAri({})).toThrow(/ARI_REST_URL.*ARI_USERNAME.*ARI_PASSWORD/)
  })

  it('presents Basic credentials', () => {
    expect(ariAuthorization(deploymentAri(DECLARED)!)).toBe(`Basic ${btoa('llamenos:ari-pass')}`)
  })
})

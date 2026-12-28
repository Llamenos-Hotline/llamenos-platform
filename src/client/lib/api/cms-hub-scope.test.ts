/**
 * #3683: entity types, CMS report types and template applies are a hub's own rows. The
 * unscoped `/settings/cms/...` list answered with EVERY hub's rows, and an unscoped template
 * apply wrote under the platform scope instead of the hub being administered. These assert
 * the path on the wire: the active hub is in the request, and with no active hub nothing is
 * sent at all.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { setActiveHub, NoActiveHubError } from './client'
import { listEntityTypes, applyTemplate } from './cms'
import { listCmsReportTypes } from './cms-report-types'

interface RecordedCall {
  method: string
  url: string
}

let calls: RecordedCall[]

beforeEach(() => {
  // Hub-scoped requests are only made under a session (#2851).
  sessionStorage.setItem('llamenos-session-token', 'test-session')
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit = {}) => {
      calls.push({ method: (init.method ?? 'GET').toUpperCase(), url: String(input) })
      return new Response('{}', { status: 200 })
    }),
  )
})

afterEach(() => {
  sessionStorage.clear()
  vi.unstubAllGlobals()
  setActiveHub(null)
})

describe('hub-owned CMS calls name the active hub (#3683)', () => {
  it('lists entity types in the active hub', async () => {
    setActiveHub('hub-A')
    await listEntityTypes()
    expect(calls).toEqual([{ method: 'GET', url: '/api/hubs/hub-A/settings/cms/entity-types' }])
  })

  it('lists CMS report types in the active hub', async () => {
    setActiveHub('hub-A')
    await listCmsReportTypes()
    expect(calls).toEqual([{ method: 'GET', url: '/api/hubs/hub-A/settings/cms/report-types' }])
  })

  it('applies a template in the active hub', async () => {
    setActiveHub('hub-A')
    await applyTemplate('jail-support')
    expect(calls).toEqual([{ method: 'POST', url: '/api/hubs/hub-A/settings/cms/templates/apply' }])
  })

  it.each([
    ['listEntityTypes', () => listEntityTypes()],
    ['listCmsReportTypes', () => listCmsReportTypes()],
    ['applyTemplate', () => applyTemplate('jail-support')],
  ])('%s with no active hub sends nothing, rather than an unscoped request', async (_name, call) => {
    setActiveHub(null)
    await expect(call()).rejects.toBeInstanceOf(NoActiveHubError)
    expect(calls).toEqual([])
  })
})

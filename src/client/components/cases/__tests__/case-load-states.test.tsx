/**
 * #4310 (cases) and #2032's desktop twin: a case read that failed must not be
 * drawn as "nothing here", a record's own hub is the one its lists are read
 * from, and the open tab is exposed as selected, not only painted.
 *
 * The real API client runs against a stubbed `fetch`, so the paths asked are
 * the ones the app would send.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createElement, type ComponentType } from 'react'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const HUB_A = 'hub-a'
const HUB_B = 'hub-b'

vi.mock('@/lib/auth', () => ({
  useAuth: () => ({
    publicKey: 'aa'.repeat(32),
    hasDeviceKey: false,
    isAdmin: false,
    hasPermission: () => false,
  }),
}))
// One identity across renders, as the real hook has: loaders depend on it.
const stable = vi.hoisted(() => ({ toast: () => {} }))
vi.mock('@/lib/toast', () => ({ useToast: () => stable }))
vi.mock('@/components/ui/help-tooltip', () => ({ HelpTooltip: () => null }))

import { setActiveHub } from '@/lib/api/client'
import { Route } from '@/routes/cases'
import { CaseDetail } from '@/components/cases/case-detail'

const entityType = {
  id: 'et-1',
  name: 'case',
  label: 'Case',
  category: 'case',
  fields: [],
  statuses: [],
  contactRoles: [],
  isArchived: false,
}

function record(id: string, hubId: string) {
  return {
    id,
    hubId,
    entityTypeId: entityType.id,
    caseNumber: id,
    assignedTo: [],
    contactCount: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  }
}

/** Path suffixes the server refuses; everything else answers. */
let refused: string[]
let asked: string[]
let records: ReturnType<typeof record>[]

function answer(path: string): unknown {
  if (path.endsWith('/settings/cms/case-management')) return { enabled: true }
  if (path.endsWith('/settings/cms/auto-assignment')) return { enabled: false }
  if (path.endsWith('/settings/cms/entity-types')) return { entityTypes: [entityType] }
  if (path.endsWith('/interactions')) return { interactions: [] }
  if (path.endsWith('/contacts')) return { contacts: [] }
  if (path.endsWith('/evidence')) return { evidence: [] }
  if (path.endsWith('/envelope-recipients')) return { summary: [], fields: [], pii: [] }
  if (path.endsWith('/records')) return { records, total: records.length, hasMore: false }
  return {}
}

beforeEach(() => {
  refused = []
  asked = []
  records = [record('rec-1', HUB_A)]
  sessionStorage.setItem('llamenos-session-token', 'test-session')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const url = new URL(String(input), 'http://test.invalid')
      const path = url.pathname
      asked.push(url.search.includes('parentRecordId') ? `${path}?children` : path)
      const key = url.search.includes('parentRecordId') ? 'children' : path
      if (refused.some(suffix => key.endsWith(suffix))) return new Response('{"error":"no"}', { status: 400 })
      const body = key === 'children' ? { records: [], total: 0, hasMore: false } : answer(path)
      return new Response(JSON.stringify(body), { status: 200 })
    }),
  )
  setActiveHub(HUB_A)
})

afterEach(() => {
  cleanup()
  sessionStorage.clear()
  vi.unstubAllGlobals()
  setActiveHub(null)
})

function renderCases() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const Page = Route.options.component as ComponentType
  render(createElement(QueryClientProvider, { client }, createElement(Page)))
}

async function openRecord(tab: string) {
  renderCases()
  fireEvent.click(await screen.findByTestId('case-card'))
  fireEvent.click(await screen.findByTestId(`case-tab-${tab}`))
}

/** The read is retried from the failed state and, answered, shows the real empty state. */
async function retry() {
  refused = []
  fireEvent.click(screen.getByTestId('load-retry'))
}

describe('the case list', () => {
  it('a failed load says so and retries, instead of "No cases yet"', async () => {
    refused = ['/records']
    renderCases()

    await screen.findByTestId('load-failed')
    expect(screen.queryByTestId('empty-state')).toBeNull()

    records = []
    await retry()
    await screen.findByTestId('empty-state')
    expect(screen.queryByTestId('load-failed')).toBeNull()
  })
})

describe.each([
  ['timeline', '/interactions', 'timeline-empty'],
  ['contacts', '/contacts', 'case-contacts-empty'],
  ['evidence', '/evidence', 'evidence-empty'],
  ['related', 'children', 'case-related-empty'],
])('the %s tab', (tab, read, emptyTestId) => {
  it('shows a failed read as failed, not empty, and retries it', async () => {
    refused = [read]
    await openRecord(tab)

    await screen.findByTestId('load-failed')
    expect(screen.queryByTestId(emptyTestId)).toBeNull()

    await retry()
    await screen.findByTestId(emptyTestId)
    expect(screen.queryByTestId('load-failed')).toBeNull()
  })

  it("reads from the record's hub, not the one being browsed", async () => {
    records = [record('rec-b', HUB_B)]
    await openRecord(tab)
    await screen.findByTestId(emptyTestId)

    const ofRecord = asked.filter(p => p.includes('rec-b') || p.endsWith('?children'))
    expect(ofRecord.length).toBeGreaterThan(0)
    expect(ofRecord.filter(p => !p.includes(`/hubs/${HUB_B}/`))).toEqual([])
  })
})

describe('the open tab', () => {
  it('is selected on the case detail', async () => {
    await openRecord('timeline')

    expect(screen.getByTestId('case-tab-timeline').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('case-tab-details').getAttribute('aria-pressed')).toBe('false')
  })

  it('is selected on the detail shown beside filtered record lists', () => {
    const client = new QueryClient()
    render(createElement(QueryClientProvider, { client }, createElement(CaseDetail, {
      record: record('rec-1', HUB_A) as never,
      entityType: entityType as never,
      entityTypes: new Map(),
      onStatusChange: () => {},
      onBack: () => {},
    })))

    expect(screen.getByTestId('case-tab-details').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('case-tab-timeline').getAttribute('aria-pressed')).toBe('false')
  })
})

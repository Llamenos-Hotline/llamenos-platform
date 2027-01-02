/**
 * #4330 — a sub-event sits under its parent on the desktop too: an event's child records are
 * split into sub-events (their entity type is an event) and linked cases, and a load that
 * failed is said rather than drawn as "none".
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { render, fireEvent, cleanup, waitFor } from '@testing-library/react'
import type { CaseRecord, EntityTypeDefinition } from '@/lib/api'

const mocks = vi.hoisted(() => ({ listChildRecords: vi.fn(), listEventLinkedReports: vi.fn() }))

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/lib/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }))
vi.mock('@/lib/format', () => ({ formatRelativeTime: () => 'now' }))
vi.mock('@/lib/record-recipients', () => ({ useRecordFieldRecipients: () => [] }))
vi.mock('@/lib/case-triage', () => ({
  useTriage: (record: { encryptedSummary: string }) => ({ title: record.encryptedSummary, status: 'open' }),
}))
vi.mock('@/components/cases/case-timeline', () => ({ CaseTimeline: () => null }))
vi.mock('@/components/cases/schema-form', () => ({ SchemaForm: () => null }))
vi.mock('@/components/cases/status-pill', () => ({ StatusPill: () => null }))
vi.mock('@/lib/api', () => ({
  listChildRecords: mocks.listChildRecords,
  listEventLinkedReports: mocks.listEventLinkedReports,
  linkReportToEvent: vi.fn(),
  updateRecord: vi.fn(),
  listRecords: vi.fn(),
}))

import { CaseDetail } from '../case-detail'

function entityType(id: string, category: string): EntityTypeDefinition {
  return { id, category, statuses: [], severities: [], fields: [] } as unknown as EntityTypeDefinition
}

const eventType = entityType('et-event', 'event')
const caseType = entityType('et-case', 'case')
const entityTypes = new Map([eventType, caseType].map(et => [et.id, et]))

function record(id: string, entityTypeId: string, title: string): CaseRecord {
  return { id, entityTypeId, hubId: 'hub-1', encryptedSummary: title, createdAt: '2026-01-01T00:00:00Z' } as unknown as CaseRecord
}

function openEvent() {
  return render(createElement(CaseDetail, {
    record: record('evt-1', eventType.id, 'march'),
    entityType: eventType,
    entityTypes,
    onStatusChange: vi.fn(),
    onBack: vi.fn(),
  }))
}

describe('event children on the desktop', () => {
  beforeEach(() => {
    cleanup()
    mocks.listChildRecords.mockReset()
    mocks.listEventLinkedReports.mockReset()
  })

  it('lists a sub-event under Sub-Events and a case under Cases', async () => {
    mocks.listChildRecords.mockResolvedValue({
      records: [record('evt-2', eventType.id, 'rest stop'), record('case-1', caseType.id, 'arrest')],
    })
    const view = openEvent()

    fireEvent.click(view.getByTestId('case-tab-subevents'))
    const subEvent = await view.findByTestId('event-sub-event-card')
    expect(subEvent.textContent).toContain('rest stop')
    expect(view.getAllByTestId('event-sub-event-card')).toHaveLength(1)
    expect(mocks.listChildRecords).toHaveBeenCalledWith('evt-1', 'hub-1')

    fireEvent.click(view.getByTestId('case-tab-cases'))
    await waitFor(() => expect(view.getAllByTestId('event-linked-case-card')).toHaveLength(1))
    expect(view.getByTestId('event-linked-case-card').textContent).toContain('case-1')
  })

  it('says a failed load failed, and loads on retry', async () => {
    mocks.listChildRecords.mockRejectedValueOnce(new Error('offline'))
    mocks.listChildRecords.mockResolvedValue({ records: [record('evt-2', eventType.id, 'rest stop')] })
    const view = openEvent()

    fireEvent.click(view.getByTestId('case-tab-subevents'))
    await view.findByTestId('load-failed')
    expect(view.queryByText('events.noSubEvents')).toBeNull()

    fireEvent.click(view.getByTestId('load-retry'))
    expect((await view.findByTestId('event-sub-event-card')).textContent).toContain('rest stop')
  })

  it("reads the event's reports from its own hub, and a failed load is not \"no reports\"", async () => {
    mocks.listChildRecords.mockResolvedValue({ records: [] })
    mocks.listEventLinkedReports.mockRejectedValueOnce(new Error('offline'))
    mocks.listEventLinkedReports.mockResolvedValue({ links: [] })
    const view = openEvent()

    fireEvent.click(view.getByTestId('case-tab-reports'))
    await view.findByTestId('load-failed')
    expect(view.queryByText('events.noLinkedReports')).toBeNull()

    fireEvent.click(view.getByTestId('load-retry'))
    await view.findByText('events.noLinkedReports')
    expect(mocks.listEventLinkedReports).toHaveBeenLastCalledWith('evt-1', 'hub-1')
  })
})

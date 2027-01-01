/**
 * Every timeline entry type the contract lists has its own translated label (#4324): a type with
 * no label of its own would show as the raw wire name, or as another type's.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { interactionTypeSchema, type CaseInteraction, type InteractionType } from '@protocol/schemas/interactions'
import { TimelineItem } from '../timeline-item'

afterEach(cleanup)

function labelOf(interactionType: InteractionType): string {
  const interaction: CaseInteraction = {
    id: crypto.randomUUID(),
    caseId: crypto.randomUUID(),
    interactionType,
    authorPubkey: 'a1'.repeat(32),
    interactionTypeHash: interactionType,
    createdAt: '2026-01-01T00:00:00.000Z',
  }
  render(<TimelineItem interaction={interaction} decryptedText={null} authorName="A" isLast />)
  const label = screen.getByTestId('timeline-item-type').textContent ?? ''
  cleanup()
  return label
}

describe('timeline entry labels', () => {
  it('names the entry a report conversion writes', () => {
    expect(labelOf('report_conversion')).toBe('Converted from report')
  })

  it('gives each contract type a label of its own', () => {
    const labels = interactionTypeSchema.options.map(labelOf)
    expect(new Set(labels).size).toBe(interactionTypeSchema.options.length)
    for (const label of labels) {
      expect(label).not.toMatch(/^$|_|^cases\./)
    }
  })
})

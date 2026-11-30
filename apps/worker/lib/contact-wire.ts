/**
 * The contact wire shape (#3109).
 *
 * `contacts` rows are answered through `contactSchema`, never as the raw Drizzle row. The row
 * names its PII column `encryptedPii`; the contract (and every generated client) names it
 * `encryptedPII`, so returning the row made a contact written as `encryptedPII` read back as
 * `encryptedPii` and no client could ever open the PII tier. The row also carries columns the
 * contract does not declare (`deletedAt`, `mergedIntoId`, `needsReencryption`, `cryptoFormat`)
 * that must not leave the server.
 *
 * An explicit mapping rather than `contactSchema.parse(row)`: parse would silently strip a
 * column the schema forgot to declare, hiding exactly this class of drift, and the compiler
 * checks this one against `Contact` key by key.
 */
import type { contacts } from '../db/schema'
import type { Contact } from '@protocol/schemas/contacts-v2'

type ContactRow = typeof contacts.$inferSelect

// `bun-jsonb` columns are typed `unknown` across the schema; the create/update body schemas
// already fixed their shape on the way in, so the contract types are restored here.
type SummaryEnvelopes = Contact['summaryEnvelopes']
type BlindIndexes = Contact['blindIndexes']

const iso = (value: Date | string): string => (typeof value === 'string' ? value : value.toISOString())

export function toContactWire(row: ContactRow): Contact {
  const contact: Contact = {
    id: row.id,
    hubId: row.hubId,
    identifierHashes: row.identifierHashes,
    encryptedSummary: row.encryptedSummary,
    summaryEnvelopes: row.summaryEnvelopes as SummaryEnvelopes,
    tagHashes: row.tagHashes,
    blindIndexes: row.blindIndexes as BlindIndexes,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    // Null for a contact that was never contacted; the contract requires a timestamp, and
    // creation is the moment the contact first existed in the directory.
    lastInteractionAt: iso(row.lastInteractionAt ?? row.createdAt),
    caseCount: row.caseCount,
    noteCount: row.noteCount,
    interactionCount: row.interactionCount,
  }
  // Optional in the contract: absent, not null, when the tier was never written.
  if (row.nameHash != null) contact.nameHash = row.nameHash
  if (row.trigramTokens != null) contact.trigramTokens = row.trigramTokens
  if (row.encryptedPii != null) contact.encryptedPII = row.encryptedPii
  if (row.piiEnvelopes != null) contact.piiEnvelopes = row.piiEnvelopes as SummaryEnvelopes
  return contact
}

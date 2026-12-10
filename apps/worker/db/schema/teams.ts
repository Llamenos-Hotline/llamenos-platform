/**
 * Teams domain tables: teams, team members, and contact-team assignments.
 * Teams are hub-scoped organizational groups with encrypted names/descriptions.
 */
import { relations } from 'drizzle-orm'
import {
  foreignKey,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core'
import { contacts } from './contacts'
import { hubs } from './settings'
import { users } from './users'
import { cryptoFormatCheck, cryptoFormatColumn, CRYPTO_FORMAT_V2 } from '../crypto-format'

// ---------------------------------------------------------------------------
// teams
// ---------------------------------------------------------------------------

export const teams = pgTable(
  'teams',
  {
    id: text('id').primaryKey(),
    hubId: text('hub_id')
      .notNull()
      .references(() => hubs.id, { onDelete: 'cascade' }),
    /**
     * `{ name, description }` as one `hub`-tier document (type `team`, format
     * 2), sealed to the hub's `members` group (#2961); its headers are in
     * `sealed_document_headers`.
     */
    sealedBlob: text('sealed_blob').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V2),
  },
  (table) => [
    cryptoFormatCheck('teams', table.cryptoFormat),
    index('teams_hub_idx').on(table.hubId),
    // The target of contact_team_assignments' composite (team_id, hub_id) FK (#3442).
    unique('teams_id_hub_id_unique').on(table.id, table.hubId),
  ],
)

// ---------------------------------------------------------------------------
// team_members
// ---------------------------------------------------------------------------

export const teamMembers = pgTable(
  'team_members',
  {
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userPubkey: text('user_pubkey')
      .notNull()
      .references(() => users.pubkey, { onDelete: 'cascade' }),
    addedBy: text('added_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.teamId, table.userPubkey] }),
    index('team_members_user_idx').on(table.userPubkey),
  ],
)

// ---------------------------------------------------------------------------
// contact_team_assignments
// ---------------------------------------------------------------------------

export const contactTeamAssignments = pgTable(
  'contact_team_assignments',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    contactId: text('contact_id').notNull(),
    teamId: text('team_id').notNull(),
    hubId: text('hub_id').notNull().references(() => hubs.id, { onDelete: 'cascade' }),
    assignedBy: text('assigned_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique('contact_team_unique').on(table.contactId, table.teamId),
    index('contact_team_contact_idx').on(table.contactId),
    index('contact_team_team_idx').on(table.teamId),
    index('contact_team_hub_idx').on(table.hubId),
    // Both edges are composite, so an assignment's contact and team are in the
    // assignment's hub, and so in each other's (#3442). All three columns are NOT NULL,
    // so the composites also refuse an orphan contact_id or team_id.
    foreignKey({
      name: 'contact_team_assignments_contact_hub_fk',
      columns: [table.contactId, table.hubId],
      foreignColumns: [contacts.id, contacts.hubId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'contact_team_assignments_team_hub_fk',
      columns: [table.teamId, table.hubId],
      foreignColumns: [teams.id, teams.hubId],
    }).onDelete('cascade'),
  ],
)

// ---------------------------------------------------------------------------
// Relations
// ---------------------------------------------------------------------------

export const teamsRelations = relations(teams, ({ many }) => ({
  members: many(teamMembers),
  contactAssignments: many(contactTeamAssignments),
}))

export const teamMembersRelations = relations(teamMembers, ({ one }) => ({
  team: one(teams, {
    fields: [teamMembers.teamId],
    references: [teams.id],
  }),
  user: one(users, {
    fields: [teamMembers.userPubkey],
    references: [users.pubkey],
  }),
}))

export const contactTeamAssignmentsRelations = relations(
  contactTeamAssignments,
  ({ one }) => ({
    team: one(teams, {
      fields: [contactTeamAssignments.teamId],
      references: [teams.id],
    }),
  }),
)

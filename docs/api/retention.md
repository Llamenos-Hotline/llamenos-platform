# Retention API

Spec: `docs/superpowers/specs/2026-11-25-v2-retention-and-deletion.md` (R2, R3, R4, R8). Issue: #2186.

Retention is **not opt-in**. Every hub has one `retention_settings` row per category from the moment
it is created, at the platform default, and the daily purge enforces them with no admin action.

## Categories (a closed list)

| Id | What it purges | Clock |
|---|---|---|
| `call_records` | call records (provider media first), call tokens | created |
| `notes` | notes and replies | created |
| `messages` | **the whole conversation skeleton**: conversation, messages, contact identifiers, files (blobs first), Signal queue; and messages older than the window in a live conversation | last activity |
| `audit_log` | audit entries | created |
| `records` | closed case records and their children and files; events and contacts with no remaining case and no activity | closed / last activity |
| `identities` | Signal identities, subscribers | last seen / last delivery |
| `bans` | bans and re-entry notes (digest and sealed free-text reason) | created |
| `broadcasts` | blast content, after delivery (counts stay) | delivered |
| `security` | security events, push reminders | created |
| `devices` | push/VoIP tokens, wake key and IP hash of an inactive device (the key stays) | last seen |
| `scheduling` | join requests, availability blocks, past overrides | ended |

`security` and `devices` rows carry no hub (a user may sit in several), so no hub chooses their
window: they are purged at the platform default, and a hub's `PATCH` for them is refused (400).

The ids `call_records` and `messages` predate the list and are on the wire in every shipped client;
they are the spec's `calls` and `conversations`.

Every table is accounted for by `apps/worker/services/retention-lifetimes.ts`, and
`retention-coverage.test.ts` fails for a table that declares no lifetime.

## Hub settings

- `GET /api/hubs/:hubId/retention` (`retention:manage`): one row per category.
- `PATCH /api/hubs/:hubId/retention` (`retention:manage`): `{ settings: [{ category, retentionDays }] }`.
  Each value must lie within the platform's `[floor, maximum]` for the category (400 otherwise).

The purge reads the *effective* window: the hub's choice clamped into the platform's range.

## Platform limits

- `GET /api/retention/platform-floors` (`system:manage-instance`): for every category,
  `minRetentionDays` (floor), `defaultRetentionDays` and `maxRetentionDays`. A limit the operator has not
  set shows its starting value.
- `PATCH /api/retention/platform-floors`: `{ floors: [{ category, minRetentionDays?, defaultRetentionDays?, maxRetentionDays? }] }`.
  Only the limits named change; the result must satisfy floor <= default <= maximum (400 otherwise).
  Audited. A hub whose window the new range no longer contains is clamped at once, and the change is
  written to that hub's audit log as `retentionSettingsClamped` (`category`, `from`, `to`).

## Deletion (§5.1)

Retention, an admin's user delete and hub deletion delete in one order: provider media, our blobs
(by listing `files/<id>/`), rows. A subject a step cannot delete keeps its rows, is counted in
`deletion_pending` (counts only), is retried by the next run, and raises the `provider-media` incident
(#2353) once after three runs. Nothing is reported deleted while an earlier step is pending.

- Contacts are hard-deleted (bulk delete and merge); there is no `deleted_at`.
- `DELETE /api/hubs/:hubId` deletes every file's blobs before any row, and every hub-scoped table.
- `DELETE /api/users/:pubkey` runs the erasure cascade and removes the row.

## Orphan report (R8)

Platform operator only (`system:manage-instance`). Blobs live under `files/<file id>/` in one bucket, so
the listing is platform-wide, paginated, and an orphan is a blob whose file id no `files` row names.

- `GET /api/retention/orphans?cursor=&limit=` -> `{ orphanCount, orphanBytes, deletableCount, scanned, nextCursor? }`. Counts and bytes only; deletes nothing.
- `POST /api/retention/orphans/delete` `{ cursor?, limit?, expectedDeletableCount }`: re-scans that page and
  deletes only orphans **older than 7 days**, and only if the count still equals what the operator confirmed (409 otherwise).

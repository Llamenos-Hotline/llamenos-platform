# #3871 step 1–2: backend BDD ↔ integration-bun overlap audit and gap list

Date: 2026-12-21. Scope: `apps/worker/__tests__/integration-bun/` (57 files, 729 tests)
vs backend BDD (`packages/test-specs/features/**` tagged `@backend`, driven through the
real HTTP API by `tests/steps/backend/`; 1203 tests in the main project plus 55
`@global-setting` and 39 `@simulated-telephony`).

Method: every integration file's describe/test titles and header were read; the route
paths each file exercises were extracted and matched against the paths the BDD step
definitions call; overlapping behaviours were checked against the named scenarios below.

## Outcome

**No integration test was removed.** Every one of the 57 files asserts something the
BDD suite does not assert: a database row/column/constraint, a reader-set or envelope
recipient list, a crypto vector through the C-ABI, a wire shape, a concurrency/pool
invariant, or a no-plaintext-leak check. Where a file ALSO exercises a user-visible
behaviour that BDD covers, the overlap is partial and the reason to keep the
integration copy is recorded per file below (issue #3871: "No behaviour is tested in
both suites without a stated reason"). The tier is already the "internals" tier the
issue wants it to be — the de-duplication pass found no test whose asserted behaviour
is fully covered by a named BDD scenario.

Decision key: **KEEP** = stays in integration-bun; the reason names what it asserts
that BDD does not. Overlapping BDD scenarios are cited so the partial overlap is on
record.

## Overlap list (per-file decisions)

### Wire-shape contracts (kept by #3871's own rule: "the response shapes clients decode")

| File | Overlapping BDD | Decision |
|---|---|---|
| `blast-wire-contract.test.ts` | none calling blast CRUD shapes; `security/race-conditions.feature` "Concurrent blast send only transitions once" touches sends | KEEP — asserts the single-language `{ body }` wire shape of create/get/list/send against the Zod schema; BDD asserts no blast response shape. |
| `contact-wire-contract.test.ts` | `core/cms-contacts.feature` "Create contact with encrypted profile", "Update contact profile" | KEEP — asserts POST/GET/list/lookup/search answer the declared shape incl. the omitted-not-null PII tier; BDD asserts behaviour, not the decoded shape. |
| `conversation-list-wire-contract.test.ts` | `security/conversations-hub-scope.feature` (all 6 scenarios), `core/messaging-flow.feature` list/filter scenarios | KEEP — asserts `conversationListResponseSchema` / `messageListResponseSchema` / `conversationResponseSchema` incl. pagination totals and the no-null-assignee rule; BDD asserts visibility, not schema conformance. |
| `entity-type-wire-contract.test.ts` | `core/entity-schema.feature` "Create an entity type", "Update entity type — add a field" | KEEP — asserts every OUTPUT-schema key the Swift/Kotlin codegen reads; BDD does not check the full key set. |
| `identity-members-directory.test.ts` | **none** — no BDD step calls `/api/identity/members` (gap G2) | KEEP — iOS `UsersListResponse` shape + PII-minimisation + authorisation boundary; the only coverage of this route anywhere. |

### Crypto vectors and reader/envelope internals (no BDD equivalent possible at API level)

| File | Overlapping BDD | Decision |
|---|---|---|
| `ban-digest.test.ts` | `admin/platform-bans.feature` "Ban evaluation refuses a malformed blinded element", "Search evaluation refuses a malformed blinded element" | KEEP — RFC 9497 OPRF vectors, crate vs independent reference; BDD covers only the refusal surface. |
| `case-record-vectors.test.ts` | `core/cms-records.feature` "Create record with encrypted content and blind indexes" | KEEP — per-purpose record vectors through the server binding; cross-purpose refusal is not API-observable. |
| `hub-chain-vectors.test.ts` | `security/hub-membership-isolation.feature` role-link scenarios | KEEP — `hub-chain.json`/`recovery.json`/`hub-invite.json` vectors through `ffi_hub_chain` + test-mock parity; crate-level. |
| `v2-vectors.test.ts` | `security/e2ee-roundtrip.feature`, `core/relay-event-delivery.feature` "All relay events are encrypted with the server event key" | KEEP — HPKE-wrap and server-event vectors through the C-ABI in `ffi.ts` byte order; BDD round-trips via clients, not the server binding. |
| `device-key-binding.test.ts` | `security/sigchain-integrity.feature` "A user's chain may not name another user's X-Wing key", "A device may not register another user's encryption key"; `security/device-lifecycle.feature` | KEEP — vector coverage of the append path, registration bound to one user (#2496), genesis/registration race, mock↔crate genesis parity. BDD covers the two refusal behaviours; the vectors and the race are integration-only. |
| `admin-definition.test.ts` | `security/note-write-guards.feature` "A note with no admin envelope is refused and nothing is stored", "A note whose envelopes name no admin key is refused"; `security/e2ee-roundtrip.feature` "Multi-admin envelope verification" | KEEP — envelope-guard ↔ invariant agreement (who is counted is who is accepted), revoked-key/erasure-in-flight recipients, 503 fail-closed; BDD asserts the refusal, not the guard/invariant identity. |
| `contact-readers.test.ts` | `core/cms-contacts.feature` "Volunteer with contacts:view can list but not create" | KEEP — `GET /directory/envelope-recipients` tier membership by permission not role, escrow inclusion, 503 no-admin refusal; **no BDD step calls this route** (gap G4). |
| `hub-reader-sets.test.ts` | `security/hub-key-lifecycle.feature` "An instance admin with no role in the hub cannot install or read its key distribution" | KEEP — `readersFor` purpose sets, escrow-key lifecycle and the D1 super-admin exclusion; **no BDD step calls `/readers` or `/escrow-key`** (gap G4). |
| `sealed-write-readers.test.ts` | `security/note-write-guards.feature` (note/message refusal scenarios); `core/cms-records.feature` "A record write that names a plaintext triage field is refused" | KEEP — the 422/503 reader-guard matrix across records/events/contacts/uploads/evidence incl. re-seal-away-from-admin updates and bulk-batch atomicity; BDD covers the note/message slice only. |
| `inbound-message-hub-admin-readers.test.ts` | `security/note-write-guards.feature` "A client-sealed message that names no admin key is refused", "A client-sealed message that includes the admin key is stored" | KEEP — webhook-path sealing on a deployment with no admin env keys (#1034): hub-admin device opens it; refusal when no device registered. BDD covers the client-sealed slice, not the inbound webhook path (gap G10). |
| `call-history-own.test.ts` | `core/call-history-own.feature` — all 6 scenarios ("A volunteer reads back the call they answered…", "A volunteer never sees a call another volunteer answered", "Past the access window…", "Widening the window…", "A settings PATCH that does not name the window leaves it alone", "The window is bounded…") | KEEP — `subjectReadersFor` set computation, seal-time recipient fixing, the one-query own-bound (count/page agreement), service-level window semantics. The user-visible surface is fully BDD-covered; the integration copy asserts the reader sets and DB rows behind it. |
| `hub-key-rotation.test.ts` | `security/hub-key-lifecycle.feature` "Hub key rotation on member departure", "A hub key write that names a stale generation is refused and changes nothing" | KEEP — rotation completeness invariants (no orphaned member, no value left under the old key, optimistic-concurrency on the read value, due-flag lifecycle); BDD covers the API refusal/rotation slice. |
| `hub-member-removal-envelope-revocation.test.ts` | `security/hub-key-lifecycle.feature` "Removed member loses hub key access"; `security/hub-membership-isolation.feature` "Removing a volunteer from a hub revokes their access to it" | KEEP — job-queue internals: exactly one user-scope job per departure, only for the left hub, idempotent on double-record/re-add (#1601). BDD asserts the access outcome, not the queue. |
| `conversation-claim-rewrap.test.ts` | `core/messaging-flow.feature` "Conversation is assigned to available volunteer" (assignment only) | KEEP — pre-claim re-wrap (#1512) and the newer-key confirmation gate (#2143): append-only envelopes, assignee-only addressing, withheld-key pagination. **No BDD scenario covers re-wrap** (gap G3). |
| `jsonb-envelope-binding.test.ts` | `admin/erasure.feature` "Admin can view envelope revocation jobs" | KEEP — Bun-driver JSONB binding: the revocation job actually strips envelopes and counts rows, usage arrays stay arrays, typed delivery rows (#1595, #2286). BDD lists jobs; it never asserts the strip effect (gap G5). |
| `hub-invite-signing.test.ts` | `core/invite-lifecycle.feature` "The pending member's record is the inviter's signature…", "An invite its inviter did not sign is refused", "An invite whose roles differ from what the inviter signed is refused", "An invite signed by a device that is not the creator's is refused" | KEEP — crate-level verification of the signed record against the stored chain, widened/re-pointed/attributed refusals, single-use codes, record travel with the pending row. BDD covers the API refusals; the chain-binding verification is integration-only. |

### At-rest sealing (server-side confidentiality; not API-observable)

| File | Overlapping BDD | Decision |
|---|---|---|
| `sealed-contact-details.test.ts` | `core/call-preference.feature` (number held/corrected/removed scenarios) | KEEP — raw-row dumps hold no plaintext phone/name/token, per-user key binding, damaged-row fail-closed ringing (#2181), boot re-seal, DB refusal of plaintext legacy writes. BDD covers the preference behaviour, not the at-rest property. |
| `volunteer-identity-probe.test.ts` | `security/permission-matrix.feature` "<role> <expected> access to update volunteer", "…access to list invites"; `core/call-preference.feature` | KEEP — probe values absent from every column and from server logs after API creation; the authorisation describe re-checks the 403s **and** that the refusal body/DB leak no probe value and the stored name is unchanged — assertions the status-only BDD matrix does not make. |
| `messaging-secrets-at-rest.test.ts` | `admin/provider-setup-configure.feature` "Credentials are never returned in any response" | KEEP — column-level sealing (#3031), PATCH keep/replace semantics, boot re-seal of cleartext configs, refusal to store unsealable credentials. BDD covers the response surface only. |
| `provider-retired-webrtc-credentials.test.ts` | none | KEEP — migration-time stripping of retired fields from sealed configs, idempotence, unreadable-row skip. Internal by design. |
| `erasure-keeps-sigchain.test.ts` | `admin/erasure.feature` "Admin executes immediate erasure" | KEEP — chain survives erasure and still verifies; restrict-FK refuses a bare DELETE of a chain-holder (#3278). DB invariant. |
| `erasure-residue.test.ts` | `admin/erasure.feature` "Admin executes immediate erasure" | KEEP — residue sweep (roles/memberships/languages/prefs/Signal contact/security events), erased_at is not a chain-verification bypass. DB-level GDPR assertions (gap G5). |
| `erasure-user-references.test.ts` | `admin/erasure.feature` "Admin executes immediate erasure" | KEEP — per-table delete/set-null decision matrix, inviter/issuer anonymisation, invite cleanup. DB-level (gap G5). |

### Cross-hub boundary matrices (assert the victim hub's ROWS are untouched — BDD asserts statuses)

| File | Overlapping BDD | Decision |
|---|---|---|
| `entity-schema-hub-scope.test.ts` | `core/entity-schema.feature` "Volunteer cannot manage entity types"; `security/hub-row-binding-scope.feature`, `security/hub-owned-routes-scope.feature` | KEEP — PATCH/DELETE/customize/POST bound to the path hub for entity/report/relationship types, body-hubId refusal, unscoped-mount platform scope, victim-hub-untouched assertions. BDD covers the unscoped-route disappearance, not this verb×scope matrix. |
| `entity-type-routes.test.ts` | `core/entity-schema.feature` CRUD scenarios | KEEP — by-id hub/unscoped resolution, `?hubId=` disagreement refusal, factory dispatch against the real service. DB-state assertions. |
| `records-hub-bind.test.ts` | `core/cms-triage.feature` "POST /records/convert-from-report creates a case record atomically"; `core/cms-events.feature` "Cannot link a case record to an event record in another hub"; `admin/cms-advanced.feature` cross-hub sharing scenarios | KEEP — parentRecordId/contactLinks binding, whole-request refusal on one foreign link, service-level enforcement without the router, the ONE stored cross-hub switch. BDD covers the conversion/link slices. |
| `records-hub-scope.test.ts` | `admin/cms-advanced.feature` "Admin can query records across all their hubs once sharing is enabled", "A cross-hub query is refused while cross-hub sharing is off"; `core/cms-cross-hub.feature` | KEEP — crossHub list/total never leaks a foreign row through any filter, by-source and by-number existence indistinguishability, convert-from-report boundary. **`by-number` and `interactions/by-source` have no BDD step** (gap G6). |
| `hub-resource-binding.test.ts` | `security/hub-row-binding-scope.feature`, `security/hub-owned-routes-scope.feature`, `security/note-write-guards.feature` "A note on another hub's call is refused" | KEEP — router×resource 404-indistinguishability matrix, contacts-timeline bound, note filed only under the path hub, #2113 no-admin-envelope refusal before store. BDD covers the note slice and the unscoped mounts. |
| `hub-user-authority.test.ts` | `security/hub-isolation.feature` "Hub admin's user list contains only members of their hub", "Hub admin cannot read another hub's user by pubkey", "Hub admin cannot update or delete another hub's user", "A user created inside a hub is a member of that hub only"; `security/permission-matrix.feature` users outlines | KEEP — the #2153/#1099 defect class: hub grants must never land in the global `users.roles` column; asserts the column, the 403/404 matrix through the real router, dual-membership edit bounds, super-admin edit refusal from inside a hub. BDD asserts the statuses; the column invariant is integration-only. |
| `hub-invite-authority.test.ts` | `security/permission-matrix.feature` invite outlines + "A super-admin who is no member of the hub cannot invite into it"; `core/invite-lifecycle.feature` "Admin creates an invite", "Admin can list invites", "Admin can revoke an invite", "Volunteer cannot create invites"; `security/hub-membership-isolation.feature` "Invites that grant hub roles cannot be issued outside a hub" | KEEP — hubRoles-only authority (no global role written), cross-hub revoke 404-indistinguishable from missing, escalation refusal, pending-member-no-role DB state (#3133). BDD covers the user-visible permission slice. |
| `erasure-hub-scope.test.ts` | `admin/erasure.feature` "Admin can list erasure requests", "Non-admin cannot access erasure admin endpoints", "Admin can view envelope revocation jobs", "Admin sends device wipe command" | KEEP — the cross-hub/platform-scope boundary matrix (hub list never widens, no hub-less roster, platform endpoint refuses hub admins, wipe-device/POST-erasure subject boundaries incl. dual-membership and key-holding hubs). **BDD has only the single-hub happy paths; `/erasure/platform/requests` has no BDD step** (gap G1). |
| `settings-scope.test.ts` | `security/hub-scoped-call-settings.feature` (all 4 scenarios); `core/entity-schema.feature` "Enable case management for a hub" | KEEP — #2367 row-level scope invariant across ~15 settings/CMS routes: every case asserts the deployment ROW is byte-identical after a refused hub-scoped write (a status-only test passed against the defect). BDD covers spam/call settings only. |
| `hub-settings-concurrency.test.ts` | `security/race-conditions.feature` (other resources) | KEEP — #1144 disjoint-key concurrent writes all persist, same-key writes converge, usage increments. No BDD settings-race scenario (gap G8). |
| `recovery-group-share-membership.test.ts` | `security/recovery-group.feature` "A holder removed from the hub cannot prove liveness", "A holder removed from the hub can no longer read their envelope", "Rotating a recovery group excludes the departed holder…" | KEEP — contributeShare authorisation against real rows (#1620): removed holder refused and writes nothing, fail-closed on unresolvable membership, threshold excludes removed holders, Bun-driver JSONB read-back. BDD covers liveness/envelope/rotation, not contribution. |

### Chain, admin-count and lifecycle invariants

| File | Overlapping BDD | Decision |
|---|---|---|
| `hub-chain-append.test.ts` | `security/hub-membership-isolation.feature` "A role link may name a never-registered pubkey, and creates no account", "A role granted before its grantee registers is theirs once they redeem an invite" / "…once an operator creates their account"; `security/role-vocabulary-sealed.feature` "A hub role cannot carry instance-level authority" | KEEP — genesis/append CAS (409 on stale head), crate refusal codes, cache-never-wider/narrower-than-chain invariants (#3185), chain_last_admin variants, hub-id profile. BDD covers the grant-before-registration behaviours. |
| `hub-chain-restore.test.ts` | none | KEEP — #3717 backup-restore fork/re-submit semantics. Internal (operator-facing); gap G11 if a scenario is ever wanted. |
| `hub-last-admin.test.ts` | `security/hub-membership-isolation.feature` "The only admin of a hub cannot revoke their own role" | KEEP — last-admin/last-role-manager (#3230) invariants across updateUser/deleteUser/erasure/role-edit, active-only counting, concurrency race freedom, migration 0059 repair. BDD covers the one self-revoke scenario. |
| `hub-founder-role.test.ts` | `core/hub-management.feature` "Create and list hubs via API"; `admin/hub-onboarding.feature` "User with system:create-hub creates own hub" | KEEP — founder admin resolved by permission when the shipped role no longer grants admin; 400 with no hub left behind when none does. Edge cases + DB assertions. |
| `hub-timezone.test.ts` | `shifts/shift-timezone.feature` "Shift time zone is respected", "A shift written for another zone's clock does not ring" | KEEP — storage default (UTC), #1643 PATCH-omits semantics, roster/DST computation from the stored zone. BDD covers the ringing behaviour. |
| `ivr-audio-hub-isolation.test.ts` | `admin/ivr-language-hub-override.feature` (language menus, not audio) | KEEP — per-hub `ivr_audio` storage (#2239), signed-URL repointing refusal, hub-delete cleanup, platform-default permission boundary. No BDD audio-isolation scenario (gap G7). |

### Driver, pool, constraint and dev-surface internals (no BDD equivalent)

| File | Overlapping BDD | Decision |
|---|---|---|
| `empty-array-decode.test.ts` | none | KEEP — #3225/#3202 Bun-driver empty-array decode. Driver invariant. |
| `files-hub-owner-constraints.test.ts` | `core/hub-files.feature` (upload/read boundary scenarios) | KEEP — #2486 DB constraints: no trigger fills a missing hub, owner-kind required, cross-hub case/conversation file refusal, validated FK evidence. BDD covers the API slice; the constraints are DB-level. |
| `hub-owned-rows-constraints.test.ts` | `security/hub-row-binding-scope.feature` "A record cannot be created in no hub" | KEEP — #2464 per-table hub FK/NOT NULL constraints incl. non-existent-hub refusal. DB-level. |
| `roles-no-plaintext-check.test.ts` | `security/role-vocabulary-sealed.feature` "A role named in the clear is refused at both scopes" | KEEP — the DB CHECK constraint itself (custom vs seeded default, slug=id, NULL is_default, update path). BDD covers the API refusal. |
| `definition-replace-concurrency.test.ts` | `core/entity-unification.feature` "Template application is idempotent within a hub" | KEEP — concurrent template application survives (race, not idempotence-of-one). |
| `boot-fanout.test.ts` | none | KEEP — #2586 cold-pool fan-out deadlock freedom. Pool invariant. |
| `pool-deadlock.test.ts` | `security/audit-integrity.feature` "Concurrent audited writes keep the hash chain linear" | KEEP — #1208 pool-smaller-than-writers audited writes, pool-gate refusal of root-pool queries inside transactions, loud failure naming holders. BDD covers chain linearity via the API. |
| `pool-idle-reclaim.test.ts` | none | KEEP — #3251 idle-timeout env semantics and connection reclaim. Driver/pool invariant. |
| `ttl-cleanup-metrics.test.ts` | none | KEEP — cleanup metrics over column defaults. Internal. |
| `dev-fixtures.test.ts` | `admin/sample-dataset.feature` seeding scenarios; `security/auth-hardening.feature` dev-route gating | KEEP — fixture service chain/PUK genesis, signed role grants, refused bundles, removed unsigned add-member route. Dev-surface internals. |
| `seeders-hold-no-triage-state.test.ts` | `admin/sample-dataset.feature` "Seeding builds the fixed fictional dataset in one hub" | KEEP — seeders write no plaintext triage state; assignee-sealed summary opens with template default status; rollout-window column nulling. DB-level. |
| `test-reset-evidence.test.ts` | `security/auth-hardening.feature` "Dev reset requires DEV_RESET_SECRET when configured" | KEEP — reset with an evidence row present (FK ordering). Dev-surface internal. |

## Ranked gap list (step 2) — feature areas/routes with no BDD coverage

Ranked by user-facing risk. "No step" = no file in `tests/steps/backend/` calls the
route family; verified by grep over the step definitions. New scenarios are follow-up
PRs (one per feature area, #3871 step 3) — none are written here.

| # | Area / routes | What is missing | Risk |
|---|---|---|---|
| G1 | **Data deletion — erasure platform scope & cross-hub boundaries**: `GET /api/erasure/platform/requests`, `GET /api/hubs/:hubId/erasure/requests` (cross-hub), `POST /api/erasure/:userId`, `POST …/wipe-device/:devicePubkey` | BDD (`admin/erasure.feature`) has single-hub happy paths + non-admin refusal only. No scenario for: platform roster refuses hub admins / never widens for super-admin; hub list never shows another hub's or hub-less subjects; wipe/erase subject boundaries (dual membership, key-holding hub, super-admin outside a hub). Integration-only today (`erasure-hub-scope.test.ts`). | **High** — GDPR: an over-broad erasure list or wipe is a cross-hub PII exposure / destructive action. |
| G2 | **Auth/permissions — member directory**: `GET /api/identity/members`, `GET /api/hubs/:hubId/identity/members` | **No BDD step calls either route.** The iOS/Android directory's PII-minimisation (no phone, no hub memberships, no role ids) and its authorisation boundary (volunteer refused, hub admin refused the instance directory, hub-only `users:read` served) exist only in `identity-members-directory.test.ts`. | **High** — this is the directory every mobile client decodes; a regression leaks PII or breaks the member screen. |
| G3 | **Message delivery — claim re-wrap & key-confirmation gate**: conversation claim, pre-claim message re-wrap, `#2143` newer-key confirmation/verification | No BDD scenario covers re-wrap at all (the `re-wrap` grep hits are recovery-group/crud, unrelated). A claiming volunteer reading pre-claim messages, append-only envelopes, assignee-only addressing, and the withheld-key confirmation flow are integration-only (`conversation-claim-rewrap.test.ts`). | **High** — message confidentiality at assignment time; a broken gate either leaks pre-claim history or silently drops messages from pages. |
| G4 | **Auth/permissions — reader-set transparency & escrow**: `GET /api/directory/envelope-recipients` (+ hub mount), `GET /api/hubs/:hubId/readers?purpose=…`, `PUT /api/hubs/:hubId/escrow-key` | **No BDD step calls any of these.** Tier membership by permission-not-role, D1 super-admin exclusion, escrow inclusion/rotation/removal guards, 503 no-admin refusal are integration-only (`contact-readers.test.ts`, `hub-reader-sets.test.ts`). | **High** — clients seal to what these routes name; a wrong set silently makes data unreadable or over-shares it. |
| G5 | **Data deletion — erasure residue & revocation effect** (DB-asserting scenarios via TestDB) | BDD executes erasure but never asserts the residue sweep (roles/memberships/prefs/Signal contact/security events), other-users' references (inviter/issuer), sigchain survival, or that envelope-revocation jobs actually strip envelopes. Integration-only (`erasure-residue/-user-references/-keeps-sigchain`, `jsonb-envelope-binding`). | **Medium-high** — GDPR completeness; a green API erasure can leave residue. |
| G6 | **Hub membership — records existence probes**: `GET /api/hubs/:hubId/records/by-number/:number`, `GET …/interactions/by-source/:sourceId` | **No BDD step calls either.** Cross-hub existence indistinguishability (404 same as missing) and same-number-per-hub isolation are integration-only (`records-hub-scope.test.ts`). | **Medium** — existence oracles leak that a number/case exists in another hub. |
| G7 | **Call routing — IVR audio isolation**: per-hub `ivr_audio` storage, signed-URL repointing, hub-delete cleanup, global-mount permission | BDD covers IVR *language* menus only (`admin/ivr-language-hub-override.feature`). Audio scope isolation (#2239) is integration-only. | **Medium** — a repointed signed URL plays another hub's recording. |
| G8 | **Hub membership — settings write races** (#1144) | `security/race-conditions.feature` covers invites/devices/MLS/provision/blast/WebAuthn/bulk-import, not hub-settings concurrent writes (disjoint keys persist, same key converges). Integration-only. | **Medium-low** — lost settings writes under concurrent admins. |
| G9 | **Hub membership — last-role-manager & erasure handover** (#3230) | BDD has "The only admin of a hub cannot revoke their own role" only. No scenario for the last *role manager*, self-erasure deferred until handover, or role-definition edits that would strip the last admin/manager. Integration-only (`hub-last-admin.test.ts`). | **Medium** — a hub wedged with no one who can manage roles is an operational lockout. |
| G10 | **Message delivery — inbound webhook on a no-admin-key deployment** (#1034) | `note-write-guards.feature` covers client-sealed messages; the inbound webhook path (stored & hub-admin-device-openable; refused when no admin device) has no scenario. Integration-only. | **Medium** — inbound messages silently unreadable or refused on fresh deployments. |
| G11 | **Hub membership — chain restore/fork** (#3717) | No BDD scenario for a restored-from-backup server: re-submission of newer links, fork refusal at an anchored seq. Integration-only (`hub-chain-restore.test.ts`). Operator-facing, awkward as an API scenario. | **Low** — rare operator path; keep integration as the home unless a TestDB-backed scenario is wanted. |
| G12 | **Message delivery — blast CRUD behaviour** | Blast coverage is shape-only (`blast-wire-contract.test.ts`) plus the send race and control-char refusals. No create/list/send behavioural scenario for the single/multi-language content contract. | **Low-medium** — bulk-send content shape regressions would be caught by the contract test, but delivery behaviour is untested at BDD level. |

Areas checked and found **already covered** (no gap): call routing/parallel ring
(`signed-call-routing.feature`, `simulated-telephony.feature`), call history own-bound
(`call-history-own.feature`), retention/orphans (`admin/retention.feature`), recovery
groups (`security/recovery-group.feature`, 40+ scenarios), hub key distribution
(`security/hub-key-lifecycle.feature`), invites lifecycle & signing
(`core/invite-lifecycle.feature`), PUK rotation, sigchain integrity, rate limiting,
audit chain, provider setup/permissions, channel config, firehose, geocoding, analytics.

## Wall time (local, this worktree's own DB + own server :3871 + own sidecars)

See the PR description for before/after numbers and the run method.

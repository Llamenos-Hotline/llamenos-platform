# Llamenos Protocol: Permission model

> Part of the [Llamenos Interoperability Protocol](PROTOCOL.md). Section numbers are stable identifiers; the index maps each one to its file.

## 7. Permission Model

Llamenos uses Permission-Based Access Control (PBAC). Users are assigned roles, and each role is a named bundle of permissions. Effective permissions are the union of all assigned roles.

### 7.1 Permission Format

Permissions are colon-separated strings: `domain:action`.

```
calls:answer
notes:read-own
settings:manage-telephony
system:manage-roles
```

### 7.2 Wildcard Support

| Pattern | Meaning |
|---------|---------|
| `*` | Global wildcard -- grants ALL permissions |
| `domain:*` | Domain wildcard -- grants all actions in domain (e.g., `calls:*` grants `calls:answer`, `calls:read-active`, etc.) |

### 7.3 Permission Resolution

```
permissionGranted(granted_permissions[], required_permission):
  1. If granted includes "*" -> true
  2. If granted includes exact match -> true
  3. domain = required_permission.split(":")[0]
     If granted includes "domain:*" -> true
  4. Return false
```

For multiple roles:

```
resolvePermissions(role_ids[], all_role_definitions[]):
  permissions = Set()
  for each role_id in role_ids:
    role = find role by id
    for each permission in role.permissions:
      permissions.add(permission)
  return Array.from(permissions)
```

### 7.4 Permission Catalog

#### Calls

| Permission | Description |
|------------|-------------|
| `calls:answer` | Answer incoming calls |
| `calls:read-active` | See active calls (caller info redacted) |
| `calls:read-active-full` | See active calls with full caller info |
| `calls:read-history` | View call history |
| `calls:read-own-history` | View the calls you answered, within the hub access window (#1342) |
| `calls:read-presence` | View volunteer presence |
| `calls:read-recording` | Listen to call recordings |
| `calls:hangup` | Hang up an active call |
| `calls:report-spam` | Report a call as spam |
| `calls:identify-caller` | Identify caller by hash (screen pop) |
| `calls:debug` | Debug call state |

#### Notes

| Permission | Description |
|------------|-------------|
| `notes:create` | Create call notes |
| `notes:read-own` | Read own notes |
| `notes:read-all` | Read all notes |
| `notes:read-assigned` | Read notes from assigned volunteers |
| `notes:update-own` | Update own notes |

#### Reports

| Permission | Description |
|------------|-------------|
| `reports:create` | Submit reports |
| `reports:read-own` | Read own reports |
| `reports:read-all` | Read all reports |
| `reports:read-assigned` | Read assigned reports |
| `reports:assign` | Assign reports to reviewers/volunteers |
| `reports:update` | Update report status |
| `reports:send-message-own` | Send messages in own reports |
| `reports:send-message` | Send messages in any report |

#### Conversations

| Permission | Description |
|------------|-------------|
| `conversations:read-assigned` | Read assigned + waiting conversations |
| `conversations:read-all` | Read all conversations |
| `conversations:claim` | Claim a waiting conversation |
| `conversations:claim-sms` | Claim SMS conversations |
| `conversations:claim-whatsapp` | Claim WhatsApp conversations |
| `conversations:claim-signal` | Claim Signal conversations |
| `conversations:claim-rcs` | Claim RCS conversations |
| `conversations:claim-web` | Claim web conversations |
| `conversations:claim-any` | Claim any channel (bypass restrictions) |
| `conversations:send` | Send messages in assigned conversations |
| `conversations:send-any` | Send messages in any conversation |
| `conversations:update` | Reassign/close/reopen conversations |

#### Users

| Permission | Description |
|------------|-------------|
| `users:read` | List/view user profiles |
| `users:create` | Create new users |
| `users:update` | Update user profiles |
| `users:delete` | Deactivate/delete users |
| `users:manage-roles` | Assign/change user roles |
| `users:read-cases` | View cases assigned to a user |
| `users:read-metrics` | View user workload metrics |
| `users:manage-devices` | Manage user devices and sigchain |

#### Shifts

| Permission | Description |
|------------|-------------|
| `shifts:read-own` | View the shift schedule, seeing only own roster entries |
| `shifts:read` | View all shifts, including who is on each roster |
| `shifts:create` | Create shifts |
| `shifts:update` | Modify shifts |
| `shifts:delete` | Delete shifts |
| `shifts:manage` | See who is clocked in, change shifts others created, and remove others' availability blocks |
| `shifts:manage-fallback` | Manage fallback ring group |
| `shifts:manage-overrides` | Manage shift overrides |
| `shifts:manage-ring-groups` | Manage ring groups and membership |
| `shifts:approve-requests` | Approve/deny shift join/leave requests |
| `shifts:request-join` | Submit shift join/leave requests |
| `shifts:set-availability` | Set own availability blocks |
| `shifts:read-availability` | View everyone's availability blocks and the reasons given for them |

**Upgrading an existing hub.** A hub's authority chain records each role's permissions as the
concrete ids covered by its signed catalogue version. Existing bundles remain valid and bounded to
that version. Adopting a newer catalogue follows the signed catalogue policy and then re-signs the
affected bundles; new permissions reach a role only after its bundle is re-signed. Eligible
pure-growth shipped work may run unattended, while custom bundles and authority or reader-purpose
changes require admin review. An interrupted upgrade resumes on a later client run. Old `escrow_set`
links remain valid; the added `shifts:read-availability` requirement applies to new v2 links.

**Listing availability is its own permission.** `GET /hubs/:hubId/shifts/availability` asks for
`shifts:read-availability` and nothing else. It used to ask for `shifts:manage`. A platform role in
a version-1 hub that names only `shifts:manage` therefore no longer lists availability blocks. This
is intended: the reasons are sealed to the holders of `shifts:read-availability`, so listing them is
granted by that name. To give a role both, name both and sign its bundle again. A role that holds
`shifts:*` keeps both. In a version-1 bundle that lets it list the blocks, not open the reasons: it is
a reader only once its re-signed bundle declares `shifts:read-availability` (§2.4.2).

#### Bans

| Permission | Description |
|------------|-------------|
| `bans:report` | Report/flag a number |
| `bans:read` | View ban list |
| `bans:create` | Ban numbers |
| `bans:bulk-create` | Bulk ban import |
| `bans:delete` | Remove bans |

#### Invites

| Permission | Description |
|------------|-------------|
| `invites:read` | View pending invites |
| `invites:create` | Create invite codes |
| `invites:revoke` | Revoke invite codes |

#### Settings

| Permission | Description |
|------------|-------------|
| `settings:read` | View settings |
| `settings:manage` | Modify all settings |
| `settings:manage-telephony` | Modify telephony provider |
| `settings:manage-messaging` | Modify messaging channels |
| `settings:manage-spam` | Modify spam settings |
| `settings:manage-ivr` | Modify IVR/language settings |
| `settings:manage-fields` | Modify custom fields |
| `settings:manage-transcription` | Modify transcription settings |

#### Audit

| Permission | Description |
|------------|-------------|
| `audit:read` | View audit log |

#### Blasts

| Permission | Description |
|------------|-------------|
| `blasts:read` | View blast history |
| `blasts:send` | Send blasts |
| `blasts:manage` | Manage subscriber lists and templates |
| `blasts:schedule` | Schedule future blasts |

#### Files

| Permission | Description |
|------------|-------------|
| `files:upload` | Upload files |
| `files:download-own` | Download own/authorized files |
| `files:download-all` | Download any file |
| `files:share` | Re-encrypt/share files with others |

#### System (Super-Admin Only)

| Permission | Description |
|------------|-------------|
| `system:manage-roles` | Create/edit/delete custom roles |
| `system:manage-hubs` | Create/manage hubs |
| `system:manage-instance` | Instance-level settings |

### 7.5 Default Roles

#### Super Admin (`role-super-admin`)

```
Permissions: ["*"]
System role: true (cannot be modified or deleted)
```

Full system access. Creates hubs, manages all settings and users. This is authority over the instance, not over its data: a super-admin is zero-knowledge and is never a reader of any hub's records (see the admin invariant in §4.15).

#### Hub Admin (`role-hub-admin`)

```
Permissions: [
  "users:*", "shifts:*", "settings:*", "audit:read",
  "bans:*", "invites:*", "notes:read-all", "notes:create", "notes:update-own",
  "reports:*", "conversations:*", "calls:*", "blasts:*", "files:*"
]
```

Full control within assigned hub(s). Manages users, shifts, settings.

#### Reviewer (`role-reviewer`)

```
Permissions: [
  "notes:read-assigned", "reports:read-assigned", "reports:assign",
  "reports:update", "reports:send-message",
  "conversations:read-assigned", "conversations:send",
  "shifts:read-own", "files:download-own", "files:upload"
]
```

Reviews notes and reports from assigned volunteers or shifts.

#### Volunteer (`role-volunteer`)

```
Permissions: [
  "calls:answer", "calls:read-active", "calls:hangup", "calls:report-spam",
  "calls:identify-caller",
  "notes:create", "notes:read-own", "notes:update-own", "notes:reply",
  "contacts:search",
  "conversations:claim", "conversations:send", "conversations:read-assigned",
  "conversations:claim-sms", "conversations:claim-whatsapp",
  "conversations:claim-signal", "conversations:claim-rcs", "conversations:claim-web",
  "shifts:read-own", "shifts:set-availability", "shifts:request-join",
  "bans:report",
  "reports:read-assigned", "reports:read-types", "reports:send-message",
  "settings:read",
  "files:upload", "files:download-own",
  "cases:create", "cases:read-own", "cases:update-own",
  "events:read", "evidence:upload",
  "hubs:read",
  "erasure:request-self",
  "teams:read", "tags:view"
]
```

Answers calls, writes notes, handles assigned conversations.

#### Reporter (`role-reporter`)

```
Permissions: [
  "reports:create", "reports:read-own", "reports:send-message-own",
  "files:upload", "files:download-own"
]
```

Submits reports and tracks their own submissions.

### 7.6 Hub-Scoped Permissions

Users can have different roles in different hubs. Permission resolution checks both global roles and hub-specific roles:

```
hasHubPermission(global_roles, hub_roles, all_role_defs, hub_id, permission):
  1. global_perms = resolvePermissions(global_roles, all_role_defs)
     If permissionGranted(global_perms, permission) -> true  (super-admin bypasses)
  2. assignment = hub_roles.find(hr => hr.hubId === hub_id)
     If no assignment -> false
  3. hub_perms = resolvePermissions(assignment.roleIds, all_role_defs)
     Return permissionGranted(hub_perms, permission)
```

### 7.7 Channel Claim Permissions

Claiming a conversation requires both the general `conversations:claim` permission and a channel-specific permission:

| Channel | Required Permission |
|---------|-------------------|
| SMS | `conversations:claim-sms` |
| WhatsApp | `conversations:claim-whatsapp` |
| Signal | `conversations:claim-signal` |
| RCS | `conversations:claim-rcs` |
| Web | `conversations:claim-web` |
| Any (bypass) | `conversations:claim-any` |
| Telegram | `conversations:claim-any`, `settings:manage` and `notes:read-all` |

Telegram has no claim permission of its own, so it has no responders group and its waiting conversations are
sealed to the hub's admins alone (§2.4.1). **Nobody who is not an admin may hold a conversation they cannot
read**: the server applies this to a claim, to auto-assignment and to a transfer, and checks it against the
members of the chain's `admins` group. Auto-assignment also passes over anyone who may not claim the
conversation's channel.

### 7.8 Growing the catalogue (#3648)

The catalogue in §7.4 grows: new domains, new permissions under existing ones. A hub's authority
must not change because it did, and in particular **a hub must never lose its admin because the
catalogue grew**: every hub always has an admin who can read what its members create (§4.15).

Inside a hub, authority comes from the hub's signed authority chain. Each role there is a bundle of
**concrete** permission ids, signed into the chain (wire spec §5.6, D12). The server resolves the
role by its id against its own role definitions, and those use wildcards (`shifts:*`). So two things
used to break when the catalogue grew:

1. **The admin role stopped resolving.** The server caches a role only if the chain bundle declares
   every concrete permission the role confers, and it expanded the role against today's catalogue.
   An old bundle lacks the new ids, so once the cache was re-derived the hub's admins were gone.
2. **History stopped verifying.** Link requirements were evaluated under today's rules. Adding a
   reader purpose makes `escrow_set` require its permission, so every older `escrow_set` failed.

**The catalogue is versioned, and a hub's chain pins its version.**

- `packages/protocol/hub-chain-permissions.json` lists the versions in `catalogVersions`, oldest
  first: the permissions and reader purposes each one introduces. Version 1 is the catalogue as it
  stood when versioning began. **To grow the catalogue, append a version.** Never edit an existing
  one. `PERMISSION_CATALOG` must equal the union of every version's permissions. A test enforces it,
  so a permission added without a version fails CI.
- A chain starts at its genesis's `catalog` (absent: version 1). A new hub is founded at the newest
  version, because the crate's `build` writes it. Only a signed `policy {kind: catalog, version}` link
  advances it, signed by a holder of role management. Every link is judged under the version in force
  at its position (wire spec §5.6, *amended by #3648*). **History verifies under the rules that were
  in force when it was written.**
- Each bundle records the version it was signed under. The server caches a role from a bundle with
  that version (`users.hub_roles[].catalogVersions`), checks the bundle against the role **expanded
  at that version**, and **resolves the role bounded to it** (`boundToCatalog`):
  - an explicit id survives if that version had it (or a version-1 bundle may name it, see below);
  - a wildcard survives unchanged when nothing under it is newer than that version;
  - otherwise the wildcard is replaced by the ids under it that the version had.

  Under the newest version this is the role itself, so a hub whose bundles are current behaves
  exactly as before. A role with no recorded version is bounded to version 1, the narrowest reading.
- **New permissions reach a hub's roles only through a signed act.** An admin device signs the
  `catalog` link, then re-signs each bundle the growth added to. Until a bundle is re-signed, its
  role keeps resolving to its old version's permissions: nothing is lost, and nothing is gained
  without a signature. A bundle may not name a permission from a version the chain has not adopted
  (`chain_permission_after_catalog`). The version adopted is always the newest **this client
  ships**, never one a server names.

  `shifts:manage` and `shifts:read-availability` are a narrow compatibility exception
  (`v1CompatibilityPermissions`): both were valid opaque ids in signed v1 bundles before version 2
  catalogued them, so a v1 bundle may still declare them.
  - **A role that names one is held to its bundle, like any other named id.** The set offered for
    signing at version 1 shows it, and it counts only if the signed bundle declares it. A role whose
    bundle omits it is dropped whole, and an empty bundle confers nothing. There is no exception for
    roles that predate this rule: sign the role's bundle again to restore it.
  - **A version-1 `shifts:*` keeps both** without its bundle listing them, and is offered for signing
    without them. It passes the guards of both; it is in no reader set by them, because no signature
    declares them (§2.4.2).

  Everywhere else they are version-2 ids.
- **Nobody joins a hub without an admin's approval.** Redeeming an invite makes a user a pending
  member, and no admin client signs a pending member in on its own, whatever the invited role
  (#3247). Every member of a hub reads what is sealed to its `members` group, and the server is the
  only source for which key redeemed an invite: the inviter's signature covers the roles, not the
  redeemer. An admin approves each person on the users page (desktop) or the invites screen (iOS,
  Android), after checking with them that they just joined. The approving device signs exactly the
  roles the verified invites name. It checks again on the head it signs on that it still manages
  roles and that none of those roles was redefined since it verified them.
- **What a device signs with nobody looking, and what waits for an admin.** No signature may cover
  permissions nobody saw, so the desktop admin job `adopt-catalog`, which runs unattended every
  minute, signs an upgrade only when **all** of it is content the client computed itself and may
  sign unattended:
  - every re-signed bundle is a **shipped default role**, and its new set is the client's **own**
    definition of that role at the shipped version (`shippedCatalogPlan`). The server is not asked
    for it;
  - every re-sign is **growth and nothing else**: nothing removed, and only ids introduced after the
    version that bundle was signed under added. A shipped role whose own definition changed is still
    part of the upgrade, never dropped from it, and makes it an admin's to confirm;
  - every re-signed bundle passes the `autoGrantable` rule. It refuses a bundle that confers role management
    or any reader-purpose permission, or that grants anything the signing device does not already
    hold.

  If any part fails these tests, the job signs **nothing**, the `catalog` link included, so the
  chain never moves ahead of bundles no admin has re-signed. A **custom** role's new set can only
  come from the server, so it never qualifies. Neither does the hub admin role, which confers role
  management. Such an upgrade is shown to an admin instead (`CatalogUpgradeReview` on the users
  page, `reviewCatalogUpgrade`): each role, with exactly the ids re-signing adds and removes, and
  the custom roles it leaves as they are. Confirming signs
  that plan and nothing else (`confirmCatalogUpgrade`). If what is left to sign changed since it was
  shown, the confirmation is refused (`HubCatalogUpgradeChangedError`).
- **An interrupted upgrade is resumed, and is never reported done before it is.** The `catalog`
  link and the re-signed bundles are separate appends, so a run can stop between them: a dropped
  connection, a closed app, or another device's link winning the head race. The chain then shows
  the half-done state itself: it is at the new version, and some bundle is still signed under an
  older one. Whether there is work left is decided from the verified chain alone
  (`catalogUpgradePending`: the chain or any bundle is behind the shipped version), so the next
  confirmation, or the next run of `adopt-catalog` when only unattended work is left, finishes it
  on **any** admin device. Each bundle is judged against the version
  **it** was signed under. A bundle that gained nothing is re-signed too, so a finished upgrade
  leaves no bundle behind. A **custom** bundle the server names more than growth for is left bounded
  to its own version, because that is a role edit and not catalogue growth; the admin is told which
  (`CatalogUpgradePlan.left`). Every chain write
  (`appendIntents`) succeeds only once the re-verified chain leaves nothing to sign. Otherwise it
  fails with `HubChainWriteIncompleteError`. A lost head race is re-decided from the new head, never
  read as success. A link the write already landed is never signed again: if it is wanted once more,
  another device undid it since, and that too is `HubChainWriteIncompleteError`.
- **An interrupted founding follows the same rule.** A founding that stopped after its genesis leaves
  the founder's bundles undefined. The job `complete-founding` defines them unattended only when all
  of them are shipped default roles. A custom founder role's set can only come from the server, and a
  bootstrap founder holds everything, so nothing would bound it. The founder is shown it instead
  (`FoundingReview`, `confirmFounding`), and until they confirm, no other write defines it on the
  side (`HubFoundingNeedsReviewError`). A set without role management is refused, because defining it
  would end bootstrap with a founder who cannot manage the hub.
- The escrow-key route asks what the chain asks: under the hub chain's version, a reader purpose or
  permission a later version introduced is no requirement yet (`hubEscrowManagePermissions`).
- **No code tests a resolved hub authority for a literal `domain:*`.** Once a later version adds
  under a domain, a role bounded to an older version holds that domain's ids, not the wildcard. Every
  question asked in wildcard form goes through the same function the authority was resolved with.
  That covers the entity-type bypass (`cases:*`), the hub-owned role ceiling, and the grant ceiling
  (`checkRoleGrantIn`: role edits, hub membership and creating an invite). Each asks
  `boundedShortfall`, which applies `boundToCatalog` to the requirement's wildcards at the hub
  chain's version. An id the requirement names explicitly is never dropped, even if the version
  predates it. Nor is a wildcard over a domain the version has nothing of: it expands to no ids, and
  an empty requirement would be met by a caller who holds nothing. The grant ceiling alone waives
  such an entry, and only when the caller's own role definition names it too (`grantShortfall`): it
  confers nothing in that hub until the upgrade is signed, and otherwise a new domain would stop a
  hub's admins granting their own role. A wildcard survives in `boundToCatalog` where nothing later
  was added under it, because some guards name ids the catalogue does not list. A granted wildcard
  that covers no catalogued id at all, such as one over a domain the catalogue does not list, is
  dropped (#3949). It expands to no ids, so every bundle declares it vacuously and the hub would
  cache the role, and a surviving wildcard would then pass guards under that domain that no bundle
  signed. A role made only of such wildcards confers nothing.
- What the server tells a client about the **account** (`/auth/me`, the member directory) is bounded
  per hub too (`resolveAccountPermissions`), so it never names an id every hub guard would refuse.

**Why this design, and not the alternative.** The other candidate kept wildcard *patterns* in the
bundles and expanded them at check time against a catalogue version the chain pins. Several things
rule it out:

- **It breaks the wire format.** Bundles commit concrete ids, and `*` is outside the §5.2 canonical
  profile. Patterns would change the bundle format and every bundle vector.
- **The crate would need the whole catalogue.** Today it treats ids as opaque. Under patterns it would
  need every id of every version just to expand a bundle.
- **One signature would cover permissions nobody saw.** A single catalogue bump would widen every
  wildcard role in the hub at once, without naming the ids it grants.

The chosen design keeps bundles concrete. Each new id reaches a role only in a bundle an admin
re-signs, naming it. The pinned version exists only for what concrete bundles cannot carry: the rules
a link is judged by. A plain "re-sign the bundles" upgrade, without a pinned version, would not have
fixed history: `escrow_set` would still be judged under today's purposes.

---


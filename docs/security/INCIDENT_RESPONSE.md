# Incident Response Runbook

**Version:** 1.3
**Date:** 2026-12-03

Procedures for responding to security incidents affecting a Llamenos deployment. For key-specific procedures (admin key compromise, device seizure, hub key rotation), see [Key Revocation Runbook](KEY_REVOCATION_RUNBOOK.md).

**Audience**: Administrators and operators responsible for a Llamenos instance.

---

## Severity Levels

| Level | Definition | Response Time | Examples |
|-------|------------|--------------|---------|
| **Critical** | Active compromise with data exfiltration risk | Immediate (< 1 hour) | Admin key compromise, server breach with running exploit |
| **High** | Confirmed compromise, no active exfiltration detected | < 4 hours | Device seizure, hostile user departure, CI/CD compromise |
| **Medium** | Suspected compromise or vulnerability discovered | < 24 hours | Unusual audit log patterns, dependency vulnerability |
| **Low** | Hardening gap or policy violation | < 1 week | Missing security header, expired backup rotation |

---

## 1. Server Compromise

### Detection Signals
- Unauthorized processes or containers running
- Unexpected configuration changes in audit log
- Anomalous outbound network connections
- Modified application binaries or container images
- Alerts from Trivy / security scanning

### Response

1. **Assess scope**: Determine if the attacker has access to the running application, database, or just the host OS.

2. **E2EE content is safe**: Even with full server access, the attacker cannot read E2EE note content, messages, or files. The server stores only ciphertext and HPKE envelopes.

3. **Rotate all server-side secrets**:
   ```bash
   # Generate new secrets
   openssl rand -hex 32  # New PG_PASSWORD
   openssl rand -hex 32  # New SERVER_SECRET
   openssl rand -hex 32  # New HMAC_SECRET (hashing only; ban entries stop matching)
   # SERVER_KEK is NOT rotated by swapping the value: it needs a re-encrypt, see KEK_ROTATION.md

   # Update .env and redeploy
   docker compose down
   # Update .env with new values
   docker compose up -d
   ```

4. **Rotate telephony credentials**: Regenerate API keys/tokens for Twilio, SignalWire, etc. in their dashboards.

5. **Review audit logs**: Check for unauthorized actions during the compromise window.

6. **Rotate hub key**: If the attacker could have captured hub key material from server memory, rotate immediately (see [Key Revocation Runbook, Section 4](KEY_REVOCATION_RUNBOOK.md#4-hub-key-rotation-ceremony)).

7. **Notify users**: Users' device keys are client-side and unaffected. They may need to re-authenticate after session invalidation.

8. **Forensics**: If the server is a VPS, request a disk image from the provider before rebuilding. Preserve logs.

9. **Rebuild**: Deploy fresh from a known-good commit. Verify with reproducible build (`scripts/verify-build.sh`).

### What the Attacker Could NOT Obtain
- Note content, message content, file content (E2EE)
- Device private keys (client-side only)
- PUK seeds (HPKE-wrapped, server has ciphertext only)

### What the Attacker COULD Obtain
- Plaintext metadata (call timestamps, durations, routing data)
- HMAC secret (lets the holder test guessed phone numbers against stored hashes)
- `SERVER_KEK` (opens provider credentials, reply addresses and queued sends; see [KEK_ROTATION.md](KEK_ROTATION.md))
- The `ban-hash-key` file (lets the holder test guessed numbers against the ban list)
- The `messaging-hash-key` file (lets the holder test guessed numbers against the stored messaging thread hashes, hub by hub)
- Telephony credentials (can make API calls to telephony providers)
- Server secret (can impersonate server on WebSocket)
- Hub key (if captured from memory — can decrypt hub events)

---

## 2. CI/CD Compromise

### Detection Signals
- Unauthorized workflow runs in GitHub Actions
- Modified workflow files or repository secrets
- Unexpected deployments or container image pushes
- Supply chain alerts (compromised GitHub Action, dependency)

### Response

1. **Revoke all GitHub repository secrets** immediately.
2. **Audit recent commits** and deployments — check for unauthorized changes.
3. **Verify all GitHub Actions are SHA-pinned** (not floating tags).
4. **Rebuild and redeploy** from a known-good commit:
   ```bash
   git log --oneline --since="2 weeks ago"  # Find last known-good commit
   git checkout <known-good-sha>
   docker compose build --no-cache
   docker compose up -d
   ```
5. **Rotate server-side secrets** (attacker may have exfiltrated from CI environment).
6. **Verify reproducible build**: Run `scripts/verify-build.sh` against the redeployed version.

---

## 3. User Account Compromise

A user's device keys have been compromised (stolen credentials, phishing, malware).

### Response

1. **Deactivate the user** in admin panel (sessions auto-revoked).
2. **Deauthorize compromised device** via sigchain (`remove-device` entry).
3. **Assess exposure**:
   - The compromised user's notes are accessible to the attacker (author envelope)
   - Other users' notes are NOT accessible (per-note HPKE wrapping, different keys)
   - Hub events during the compromise window may be accessible if the user held the hub key
   - If only the user's signing key is compromised (not encryption key): attacker can impersonate the user but cannot decrypt notes (key separation)
   - If device was seized: Argon2id (64MB memory, 3 iterations, 4 parallelism) provides meaningful delay against GPU brute-force of the PIN — begin hub key rotation within 1 hour
4. **Rotate hub key** (Section 4 of Key Revocation Runbook).
5. **Generate a new invite** for the user to re-onboard with fresh device keys.

---

## 4. Signal-Notifier Compromise

The signal-notifier sidecar (port 3100) handles Signal message delivery and contact resolution.

### Detection Signals
- Unusual entries in `signal_audit_log` table (PostgreSQL)
- Rate limiter triggering on unexpected IPs
- Bearer token auth failures in logs
- Unexpected `notify_failed` or `rate_limited` audit actions

### Response

1. **Rotate the bearer token** (`SIGNAL_NOTIFIER_BEARER_TOKEN`). The sidecar supports timing-safe comparison and token rotation (current + previous key):
   ```bash
   # Generate new token
   openssl rand -hex 32
   # Update in both app .env and signal-notifier .env
   # Restart both services
   docker compose restart app signal-notifier
   ```

2. **Review audit logs**: Query `signal_audit_log` for anomalous actions:
   ```sql
   SELECT action, identifier_hash, success, error_message, created_at
   FROM signal_audit_log
   WHERE created_at > NOW() - INTERVAL '24 hours'
   ORDER BY created_at DESC;
   ```

3. **Assess exposure**: The sidecar stores users' Signal identifiers, and can read them because it addresses the messages.
   - If the **sidecar or `SIGNAL_NOTIFIER_AT_REST_SECRET`** is compromised, treat every registered Signal identifier as exposed and tell the people affected.
   - If only the **bearer token** is compromised, the identifiers cannot be read with it, but messages can be sent through the sidecar and identifiers checked against it. Look for unexpected `notify` and `match` rows in the audit log.
   - If only the **app's database** is compromised, the stored hashes reveal nothing by themselves: they are made with a key the app does not hold. A compromised **app server** also holds the bearer token, so the previous point applies. It also uses the same Signal bridge as the sidecar, for Signal messaging, so treat the accounts the bridge has sent to as exposed too, and tell the people affected.

4. **If the app's `HMAC_SECRET` is also compromised**: It does not affect Signal contacts. The attacker can test guessed phone numbers against the hashes the app makes itself. Rotate `HMAC_SECRET` in the app; stored hashes (erased-account markers, audit IP hashes) stop matching rather than being re-hashed, because what they were made from is not stored. Read [what that breaks](KEK_ROTATION.md#if-you-did-not-change-anything) first: erased accounts are no longer recognised as erased, and the change must be acknowledged. `HMAC_SECRET` only hashes (D6): rotating it does not touch provider credentials or any encrypted data. If `SERVER_KEK` is also exposed, follow [KEK_ROTATION.md](KEK_ROTATION.md): it is a re-encrypt, not a restart.

### Key Separation Note

The server's event signing key and event encryption key are derived independently from `SERVER_SECRET` using separate HKDF labels. A signing key compromise (attacker can publish fake events) does NOT compromise event content confidentiality, and vice versa. When assessing server compromise scope, determine which derived key was exposed.

---

## 5. Dependency Vulnerability

A critical vulnerability is discovered in a dependency (Rust crate, npm package, Docker base image).

### Response

1. **Assess impact**: Is the vulnerability exploitable in Llamenos's usage of the dependency?
2. **Patch immediately** if exploitable:
   ```bash
   # Rust dependencies
   cargo update -p <crate-name>
   cargo test --manifest-path packages/crypto/Cargo.toml --features mobile
   cargo audit

   # npm dependencies
   bun update <package-name>
   bun audit

   # Docker base images
   # Update SHA256 pins in docker-compose.yml and Dockerfile
   docker compose build --no-cache
   ```
3. **Deploy the patched version**.
4. **If the vulnerability is in crypto dependencies** (`hpke`, `ed25519-dalek`, `x25519-dalek`, `aes-gcm`): Treat as Critical severity regardless of CVSS score. These crates underpin all E2EE properties.

---

## 6. Data Breach Notification (GDPR)

If personal data of callers or users may have been exposed:

### Timeline
- **72 hours**: Notify supervisory authority (from time of becoming aware)
- **Without undue delay**: Notify affected data subjects (if high risk)

### Notification Content
1. Nature of the breach and compromised data types
2. Categories and approximate number of data subjects affected
3. Likely consequences
4. Measures taken (key rotation, session invalidation, patches)
5. Contact details of DPO or responsible person

### Documenting the Breach
Record in the audit log:
- Discovery timestamp
- Scope assessment
- Actions taken with timestamps
- GDPR notification status

---

## 7. Communication Templates

### Internal (to users)

> **Security Notice**: We detected [unauthorized access to / a vulnerability in] our infrastructure on [date]. Your encrypted notes and messages remain protected — our end-to-end encryption ensures the server cannot read your data. As a precaution, we have [rotated keys / invalidated sessions / etc.]. You may need to re-authenticate. If you notice any unusual activity, contact your administrator immediately.

### External (to supervisory authority)

> We are reporting a personal data breach pursuant to Article 33 GDPR. On [date], we became aware that [description]. The breach affects approximately [N] data subjects. Due to our end-to-end encryption architecture, [note content / messages / files] were not accessible to the attacker. The following plaintext data may have been exposed: [metadata types]. We have taken the following remediation steps: [list].

---

## 7. Blast/Broadcast Abuse

The blast system sends bulk messages to subscriber lists across SMS, WhatsApp, Signal, Telegram, and RCS channels. An attacker who gains access to a hub admin account can misuse this to send malicious bulk messages to all subscribers.

### Detection Signals

- Unexpected blast creation or scheduling in audit log
- Unusual message content in blast deliveries
- Subscriber complaint volume spike
- Rate limiter events on delivery channels (`rateLimits: { sms: 10/s, whatsapp: 25/s, ... }`)
- `maxBlastsPerDay` (default: 10) limit triggered unexpectedly

### Impact Assessment

- Blast/broadcast abuse cannot expose E2EE note/message content (separate system)
- Subscriber identifiers are HMAC-hashed — an attacker with DB access cannot reverse them without `HMAC_SECRET`
- Blast content arrives in plaintext at carrier/provider — exposure is at the telco layer, not the Llamenos server

### Response

1. **Immediately deactivate the compromised admin account** via database:
   ```bash
   docker compose exec postgres psql -U llamenos -d llamenos -c "
     UPDATE users SET active = false
     WHERE signing_pubkey = '<admin_pubkey>';
   "
   ```

2. **Cancel any pending blasts**:
   ```bash
   docker compose exec postgres psql -U llamenos -d llamenos -c "
     UPDATE blasts SET status = 'cancelled'
     WHERE status IN ('draft', 'scheduled')
       AND hub_id = '<affected_hub_id>';
   "
   ```

3. **Rotate telephony provider credentials** (Twilio/SignalWire/etc. dashboard) to prevent further delivery even if the blast job queue is still running.

4. **Review audit log** for all blast-related actions in the compromise window:
   ```sql
   SELECT action, actor_pubkey, resource_type, resource_id, created_at
   FROM audit_log
   WHERE action LIKE '%blast%'
     AND created_at > NOW() - INTERVAL '24 hours'
   ORDER BY created_at DESC;
   ```

5. **Rotate the compromised admin's keys** (see [Key Revocation Runbook, Section 1](KEY_REVOCATION_RUNBOOK.md#1-admin-key-compromise-response)).

6. **Notify subscribers** if harmful content was delivered. Use a separate communication channel (not the blast system).

7. **Assess GDPR obligations**: If subscriber personal data (phone numbers, preferences) was accessed or exported, notify per Section 6 below.

---

## 8. Recovery Group Compromise

A recovery group holder's device has been compromised or seized, potentially exposing their Shamir share of a user's PUK seed.

### Severity Assessment

A single compromised holder share reveals **zero information** about the PUK seed (information-theoretic security below threshold K). The scenario only becomes critical if K or more holders are compromised simultaneously.

| Holders compromised | Risk level | Action |
|--------------------|------------|--------|
| < K (threshold) | Low — no secret derivable | Rotate recovery group, remove compromised holder |
| ≥ K (threshold) | Critical — PUK seed reconstructible | Rotate PUK immediately + rotate recovery group |

### Response

1. **Remove the compromised holder** from the recovery group via admin UI.

2. **If < K holders are compromised**: Rotate the recovery group (new shares, new holders) per [Key Revocation Runbook, Section 9](KEY_REVOCATION_RUNBOOK.md#9-recovery-group-key-rotation-ep09). The PUK itself may not need rotation.

3. **If ≥ K holders are compromised** (critical path):
   - Rotate the user's PUK immediately (new seed, new sigchain `rotate-puk` entry)
   - Generate new Shamir shares of the new PUK seed
   - Enroll a new recovery group with trusted holders

4. **Audit recovery sessions**: Check if any recovery session was initiated during the compromise window:
   ```sql
   SELECT id, hub_id, status, initiated_at, completed_at
   FROM recovery_sessions
   WHERE created_at > NOW() - INTERVAL '7 days'
   ORDER BY created_at DESC;
   ```

5. **Assess data exposure**: Even with PUK reconstruction, the attacker needs device keys to decrypt individual note envelopes. PUK alone enables future items key derivation but does not retroactively decrypt past notes unless device keys are also available.

---

## 9. Evidence Tampering

Evidence files attached to case records carry a SHA-256 hash recorded at upload. The server offers three checks, and each proves something different. This section names only those checks. There is no per-item hash-chained custody log, so do not look for one.

Every path below is under the API prefix `/api`. `<hub>` is the hub that owns the record.

### What the server gives you

| Check | Call | Permission | Proves |
|-------|------|------------|--------|
| Per-item integrity | `POST /api/hubs/<hub>/evidence/<evidence_id>/verify` with body `{"currentHash": "<64 hex>"}` | `evidence:download` | The hash you supply equals the hash recorded for that item at upload |
| Hub audit chain | `GET /api/hubs/<hub>/audit/verify?limit=<n>&offset=<n>` | `audit:read` | No entry in the hub's audit log was edited, removed or reordered since it was written |
| Platform audit chain | `GET /api/admin/audit/verify?limit=<n>&offset=<n>` | `system:view-audit` | The same, for deployment-level actions (no hub's entries are on it) |

Access history for one item is `GET /api/hubs/<hub>/evidence/<evidence_id>/access-log` (`audit:read`). It reads the hub audit chain: uploads, views, downloads, metadata reads, integrity checks and denied attempts for that item.

### What each check does not prove

- **The `verify` call does not read the stored file.** The server compares the hash you send against `evidence.integrity_hash`, which the uploading client computed over the encrypted file and the server stored as given. Compute SHA-256 over the encrypted object as it sits in storage (RustFS), not over a decrypted copy, and send that. A `valid: true` for a hash you copied from the metadata proves nothing.
- **The recorded hash is only as trustworthy as the database row.** An attacker with database write access can change the file and `integrity_hash` together. The audit chain is the cross-check: the `evidenceUploaded` entry for the item records when and by whom it was created.
- **The audit chain is tamper-evident, not tamper-proof.** An attacker with database write access who rewrites the tail of a chain and recomputes every later hash passes `verify`. Compare the chain tip (`entryHash` of the latest entry) against a copy exported earlier, if you have one.
- **`custody_entries` is not a chain.** The `custody_entries` table and `GET /api/hubs/<hub>/evidence/<evidence_id>/custody` list per-item events, but the rows are not linked by hash and nothing detects an edited or deleted row. Do not treat a clean custody list as evidence that nothing was tampered with. The `verify` call also appends an `integrity_verified` row to this table.

### Detection Signals

- `verify` returns `"valid": false`. The response is `{"valid", "originalHash", "currentHash"}`; `originalHash` is the hash recorded at upload.
- An audit `verify` returns `"valid": false` with a `firstBrokenEntry` (`id`, `seqIndex`, `expected`, `actual`, `reason`). The reasons the server emits are:
  - `previousEntryHash mismatch` — an entry was removed, inserted or reordered
  - `entryHash mismatch` — an entry's content was changed
  - `details undecryptable (audit key missing or corrupted)` — the key for that entry is missing, or its stored details are corrupted
  - `erasedAt set on an entry that still names its actor` / `erasedAt set on an entry that still carries details` — an entry is marked as erased but is not in the form erasure leaves behind
- The access log for an item shows an access you cannot account for, or a gap in time around the item.

### Impact Assessment

- Evidence integrity does NOT affect the E2EE properties of notes or messages.
- Tampering affects the reliability of case evidence, not user privacy.
- Server-side tampering requires database or storage write access (see Server Compromise, Section 1).

### Response

1. **Preserve the current state first.** Before any remediation, take a database dump and a copy of the affected storage objects, and export the audit log and the item's access log (`GET /api/hubs/<hub>/audit` and the `access-log` call above).

2. **Check the item.** Compute SHA-256 over the stored encrypted object and call `verify`:
   ```bash
   curl -X POST -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
     -d '{"currentHash": "<sha256 hex of the stored object>"}' \
     "https://api.example.com/api/hubs/<hub>/evidence/<evidence_id>/verify"
   ```
   - `valid: true` — the object matches what was recorded at upload. Continue to step 3 to check the record itself.
   - `valid: false` — the stored object, or the recorded hash, differs from the upload. Treat the item as compromised, keep step 1's copies, and go to step 4.

3. **Check the audit chain.** `verify` checks `limit` entries per call (default 500, maximum 1000) starting at `offset`. Page until the checked ranges cover `totalEntries`:
   ```bash
   curl -H "Authorization: Bearer <token>" \
     "https://api.example.com/api/hubs/<hub>/audit/verify?limit=1000&offset=0"
   ```
   Repeat with `offset=1000`, `2000`, … until `offset` reaches `totalEntries`. Run the platform chain (`/api/admin/audit/verify`) too if the incident could involve deployment-level actions.
   - `valid: true` on every page — the log is intact as far as the chain can show. Read the item's access log for access you cannot explain.
   - `valid: false` — note `firstBrokenEntry`. Entries before it are linked correctly; those from it onward cannot be trusted. Go to step 4.

4. **If a check failed, assume database or storage write access.** Treat it as a Server Compromise (Section 1). Do not re-upload or "repair" the item or the log; that destroys what you are trying to preserve.

5. **If the checks pass but access is unexplained**, use the access log to identify the acting device. Revoke that device per the [Key Revocation Runbook](KEY_REVOCATION_RUNBOOK.md).

6. **Notify affected parties.** Cases whose evidence failed a check should be flagged for legal review, with the preserved copies from step 1 and the `verify` responses.

---

## Post-Incident Review

After every Critical or High severity incident:

1. **Timeline reconstruction**: Document what happened, when, and how it was detected.
2. **Root cause analysis**: Identify the underlying vulnerability or failure.
3. **Remediation verification**: Confirm all fixes are deployed and effective.
4. **Process improvements**: Update this runbook, hardening guide, or monitoring based on lessons learned.
5. **Update threat model**: If the incident revealed a new attack vector, update [THREAT_MODEL.md](THREAT_MODEL.md).

---

## Revision History

| Date | Version | Changes |
|------|---------|---------|
| 2026-12-03 | 1.3 | Rewrote Section 9 (evidence tampering) around the checks the server actually has: the per-item `verify` call, the hub and platform audit chain `verify` calls, and the item access log. Removed references to a hash-chained custody log, `integrityValid`/`hashChainValid`, `evidence_metadata`/`custody_chain` and a GET verify call, none of which exist (#3341) |
| 2026-05-18 | 1.2 | EP01–EP09 update: added Section 7 (blast/broadcast abuse — cancel pending blasts, rotate telephony creds, audit blast log); added Section 8 (recovery group compromise — threshold analysis, holder removal, PUK rotation if ≥K compromised); added Section 9 (entity evidence chain tampering — integrity verification, chain preservation, remediation) |
| 2026-05-03 | 1.1 | Added signal-notifier compromise scenario (Section 4); added key separation note (signing vs encryption keys); added Argon2id timeline guidance for device seizure; renumbered sections |
| 2026-05-02 | 1.0 | Initial incident response runbook |

---
title: Privacy Policy
subtitle: What Llámenos collects, how it's protected, and your rights as a user.
---

**Effective date: December 4, 2026**

Llámenos is open-source crisis response software. This policy applies to the Llámenos iOS app and the backend services operated by your hub administrator. It does not apply to hubs operated by third parties — each hub's administrator is responsible for their own data practices.

---

## What We Collect

### Account and identity data

- **Your name and personal phone number** — the display name and phone number recorded for your account, and those an administrator enters when inviting someone. These are stored on the server **as readable text, not encrypted**. They are visible to your hub's administrators.
- **Device public key** — a cryptographic identifier unique to your device. Never shared outside your hub.
- **Push notification token** — used only to deliver call alerts to your device. It stays with your device record; see Push tokens under Data Retention.
- **Role and hub membership** — which hubs you belong to and your assigned role (volunteer, admin).
- **Device metadata** — device model, OS version, and app version. Collected when you register a device. Used for security monitoring and support.

### Activity data

- **Call metadata** — timestamps, call duration, which volunteer answered.
- **Call recordings** — only if your hub turns on call recording. The telephony provider records the call; our server then downloads the audio, keeps its own copy, and asks the provider to delete theirs. The server's copy is sealed with a key that the server itself holds, so **the server can read it**. The same applies to voicemail audio while it is being transcribed. If a provider refuses or fails to delete its copy, the request is retried; until it succeeds the provider still holds the audio.
- **Shift records** — which shifts you were scheduled for and whether you were active.
- **Audit log entries** — actions taken in the app (note created, report submitted, settings changed). Visible to admins only.
- **Security events** — device registrations, revocations, session activity, and account changes. Stored in your security history, visible to you and admins.

### Call transcripts — currently readable by the server

If your hub turns on transcription, transcripts of recorded calls and voicemails are produced **on the server, not in your browser or on your device**. The server sends the audio to the speech-to-text service it is configured to use. **The server therefore has the audio and the transcript text in readable form while it makes them.** The transcript is then encrypted before it is stored as a note. Call recordings and transcripts are currently readable by the server operator. Do not assume that what is said on a call that is recorded or transcribed is hidden from them.

### Content you create — end-to-end encrypted

- **Call notes** — notes you write about calls you handle, on your own device.
- **Reports and case records** — structured reports, custom fields, file attachments, and case history.
- **Contact records** — caller contact information, if recorded.
- **Messages** — inbound text messages routed to your hub.

**The server stores this content as ciphertext only.** It cannot be read by the server operator, the hosting provider, or Llámenos. This does not apply to call recordings or to the audio and text used to produce a transcript, described above. Your encryption keys are protected by your PIN and identity provider credentials, and optionally a hardware security key. Decryption happens only on your authenticated device.

### Broadcast/subscriber data

If your hub uses broadcast messaging, subscriber phone numbers are not stored as plain text. Each is sealed with a secret key that the server holds. **Anyone who has access to the server can therefore read the subscriber list.** Opt-out (STOP) requests are processed immediately and cannot be ignored.

The server keeps the **plaintext content of broadcast messages** after they are sent, together with delivery status records, until your hub's broadcast retention period removes them. The content is also given to the messaging provider (SMS, WhatsApp, Signal, or RCS) in order to deliver it.

### Recovery group data

If you configure a recovery group, the server stores:
- Your recovery group public key (used to verify recovery requests)
- Encrypted share fragments (each fragment encrypted to a specific share holder's device — the server cannot read them)
- Recovery request records (timing, status — not content)

**The server cannot reconstruct your recovery key.** Share fragments are encrypted end-to-end to each share holder's device. A minimum threshold of share holders must actively contribute their shares for recovery to succeed.

### Crash reports and diagnostics

If enabled by your hub administrator, the app may send crash reports to a diagnostics service. These contain device model, OS version, app version, and a stack trace. They do not contain call content, notes, or personal identity information.

### Location

The app does not read your device's location. Records such as events can carry an approximate location that a user enters or selects, and it is stored on the server **as readable text, not encrypted**. When a user searches for or looks up an address, the query is sent through the server to the geocoding provider your hub has configured.

---

## How We Use Data

- **To operate the app** — routing calls to on-shift volunteers, enabling note-taking, managing shifts and reports.
- **For security** — detecting abuse, maintaining ban lists, rate limiting, and providing device security history.
- **For auditing** — providing administrators with audit logs of app activity (not content).
- **For recovery** — storing encrypted share fragments so that recovery groups can help users regain access.

We do not use your data for advertising. We do not sell or share your data with third parties for commercial purposes. We do not build behavioral profiles.

---

## End-to-End Encryption

Note content, reports, contact records, and inbound messages are end-to-end encrypted. Each item uses a unique random key. Your private key never leaves your device. The server receives and stores only ciphertext for these items. Call recordings, the audio and text used to make transcripts, broadcast message content, and the account details listed above are **not** covered by this.

**What this means in practice:**

| Data type | Server can read? | Obtainable under subpoena |
|-----------|-----------------|---------------------------|
| Call notes | No | Encrypted ciphertext only |
| Call recordings (only if your hub enables recording) | **Yes** | Yes |
| Call and voicemail transcripts | **Yes**, while they are produced from the audio | The audio and the text at the time they are produced |
| Reports | No | Encrypted ciphertext only |
| Case records | No | Encrypted ciphertext only |
| Inbound messages | No | Encrypted ciphertext only |
| Recovery shares | No | Encrypted ciphertext only |
| Outbound broadcast messages | **Yes, stored in readable form** | Yes |
| Broadcast subscriber phone numbers | **Yes**, to anyone with access to the server | Yes |
| Your name and personal phone number | **Yes** | Yes |
| Event locations | **Yes** | Yes |
| Call metadata | Yes | Yes |
| Your device public key | Yes | Yes |
| Security events | Yes | Yes |

See our [Security page](/security) for a full breakdown.

---

## Data Retention

Every hub has a retention period for each category of data, and a daily purge removes items older than it. Your hub administrator can change each period within limits the platform operator sets. The starting values at the time of writing are listed here; your hub's actual settings may differ, and the operator can change the limits.

| Category | Starting retention |
|----------|--------------------|
| Notes, reports and case records | 2 years |
| Call records | 1 year |
| Messages | 180 days |
| Broadcast messages and delivery records | 30 days |
| Audit log | 2 years |
| Security events and device records (including push tokens) | 90 days |

Platform-enforced minimums prevent administrators from setting retention periods that would destroy audit evidence before required legal holds expire.

### Recovery shares

Encrypted share fragments are retained until you delete your recovery group configuration or your account is erased.

### Push tokens

Logging out ends your session but does not remove the token. The server cannot tell when the app is uninstalled. A token is removed when the device is revoked, when the push service reports it no longer valid, or when the device record is purged under the retention period above.

### Call recordings and voicemail audio at a provider

The server asks the provider to delete its copy once the server has downloaded the audio. Until the provider confirms, it may still hold it, under its own terms.

### Account data and erasure

You can request erasure of your account — see below.

---

## Account Erasure

You have the right to request deletion of your account. This section describes what erasure does today. The [Data Deletion page](/data-deletion) lists the same facts as a table.

### What erasure does

1. **Your account details are cleared.** Your name, personal phone number, roles, hub memberships, languages, and preferences are removed from your account record. The record itself stays, reduced to your public key, because other records and the tamper-evident chain refer to it. In some cases the record is removed completely.
2. **Your sessions, devices, and push tokens are deleted.** Your device's private keys are held on your device, not on the server.
3. **Your audit log entries are de-identified.** In audit entries that record your own actions, your identifier is replaced with the text `[erased]` and the key that protected their details is destroyed. The audit chain's tamper-evident structure stays intact. Entries made by other people can still contain your public key or a name they typed — for example, an entry recording that an administrator invited you.
4. **Content you wrote is not deleted.** Notes and reports you authored stay in the hub, and the hub's administrators can still read them. Your own access to them is removed. Nothing is re-encrypted, so erasure does not make this content unreadable to administrators. It is removed only by your hub's retention period or by an administrator deleting it.

### Self-service erasure

Available from your account settings on all platforms. By default, there is a delay (set by your hub admin; the default is 72 hours, minimum 24 hours, maximum 7 days) before erasure completes — the request is not carried out at once. **You can cancel during this period.** The delay is a safety feature — it protects you if you are being coerced into erasing your account.

### Emergency erasure

If you face immediate danger, a co-approver (a trusted admin or contact) can approve emergency erasure, reducing the delay to a minimum of 4 hours. The 4-hour floor exists to protect against coerced deletion of evidence when help is on the way.

### Admin erasure

Hub admins can initiate immediate erasure of any account in their hub. This is subject to audit logging.

---

## Third-Party Services

Llámenos integrates with telephony providers for call routing (Twilio, SignalWire, Vonage, Plivo, Telnyx, Bandwidth, or self-hosted Asterisk/FreeSWITCH). Your hub administrator selects the provider.

**What telephony providers receive:**

- The phone number of the caller (inbound calls)
- The phone number your hub uses to reach you, which can be your personal phone number, together with the call it is connected to
- Call duration and timestamps
- If your hub enables call recording, the **audio of the call**, which they hold until the server has downloaded it and the provider has deleted it
- They do **not** receive the notes you write in the app

**What messaging providers receive for broadcast messages:**

- Message content (SMS, WhatsApp, RCS) — the provider must receive plaintext to deliver the message
- For Signal broadcasts, content is delivered end-to-end encrypted via the Signal network

Your hub administrator may use additional third-party services (crash reporting, monitoring). Consult your hub's privacy notice for specifics.

---

## Your Rights Under GDPR

Llámenos is developed by an EU-based organization. If you are in the European Economic Area, you have the following rights under the General Data Protection Regulation:

- **Right of access** — ask what personal data is held about you
- **Right to rectification** — correct inaccurate data
- **Right to erasure** — request deletion of your account (what is and is not deleted is set out in [Account Erasure](#account-erasure) above and our [Data Deletion page](/data-deletion) for full details)
- **Right to object** — object to processing based on legitimate interests
- **Right to restrict processing** — request that processing be limited
- **Right to withdraw consent** — where processing is based on consent, withdraw it at any time

**Note on encrypted content**: Because notes and reports are end-to-end encrypted and the server cannot read them, we cannot provide a decrypted copy of content you did not access on your device. Llámenos does not currently provide a data export. We can confirm what records exist for you.

To exercise these rights, contact your hub administrator (the data controller for your hub), or reach us at [privacy@llamenos-platform.com](mailto:privacy@llamenos-platform.com).

You also have the right to lodge a complaint with your national data protection authority.

---

## Children's Privacy

Llámenos is not directed at children under 13, or under 16 in the EU. We do not knowingly collect personal data from children. If you believe a child has submitted personal data through the app, contact us and we will delete it promptly.

---

## Changes to This Policy

We will post any changes to this policy on this page and update the effective date. For significant changes, we will provide notice through the app or by email where feasible.

---

## Contact

**Privacy inquiries:** [privacy@llamenos-platform.com](mailto:privacy@llamenos-platform.com)

**Bug reports and security disclosures:** [github.com/rhonda-rodododo/llamenos-platform/issues](https://github.com/rhonda-rodododo/llamenos-platform/issues)

Llámenos is open source. You can audit what the app does: [github.com/rhonda-rodododo/llamenos-platform](https://github.com/rhonda-rodododo/llamenos-platform)

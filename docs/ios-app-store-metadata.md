# Llámenos — iOS App Store Metadata

## App Information

**App Name:** Llamenos
*(Note: The App Store does not support accented characters in the app name field. Use "Llamenos" in the name field; the in-app display name retains "Llámenos".)*
*(10 characters — well within the 30-character limit)*

**Subtitle (30 chars max):**
```
Secure crisis response
```
*(22 characters)*

**Bundle ID:** `org.llamenos.hotline`

**Primary Category:** Social Networking

**Secondary Category:** Utilities

**SKU:** `llamenos-ios-v1`

---

## App Store Listing

The listing text has one copy, the files the `release` lane uploads from `apps/ios/fastlane/metadata/en-US/`:

| Field | File | Apple's limit |
|---|---|---|
| Description | `description.txt` | 4000 characters |
| Keywords | `keywords.txt` | 100 characters |
| Promotional text (can change without a new review) | `promotional_text.txt` | 170 characters |
| What's New | `release_notes.txt` | 4000 characters |
| Privacy policy and support URLs | `privacy_url.txt`, `support_url.txt` | — |

State only what the build being submitted does. The app's languages are the ones in `packages/i18n/languages.ts`;
do not write a count or a list into the listing.

---

## Age Rating Questionnaire

Answer all questions "None" / "No":

| Question | Answer |
|----------|--------|
| Made for Kids | No |
| Cartoon or Fantasy Violence | None |
| Realistic Violence | None |
| Prolonged Graphic or Sadistic Realistic Violence | None |
| Profanity or Crude Humor | None |
| Mature/Suggestive Themes | None |
| Horror/Fear Themes | None |
| Medical/Treatment Information | None |
| Alcohol, Tobacco, or Drug Use or References | None |
| Simulated Gambling | None |
| Sexual Content or Nudity | None |
| Graphic Sexual Content and Nudity | None |
| Unrestricted Web Access | No |
| Gambling and Contests | No |

**Resulting rating: 4+**

---

## App Privacy Details (Nutrition Labels)

These declarations must be entered in App Store Connect under App Privacy. They map to the Privacy Manifest at `apps/ios/Sources/PrivacyInfo.xcprivacy`.

### Tracking

**Does this app track users?** No

The app does not use data to track users across apps or websites owned by other companies, and does not share data with data brokers. `NSPrivacyTracking: false` is declared in the Privacy Manifest.

**Tracking domains:** None

---

### Data Collected

#### User Content

| Attribute | Value |
|-----------|-------|
| Data Type | Other User Content (`NSPrivacyCollectedDataTypeOtherUserContent`) |
| Collected | Yes |
| Linked to Identity | Yes — content is cryptographically linked to the volunteer's device key |
| Used for Tracking | No |
| Purpose | App Functionality — volunteers write encrypted call notes and case reports |

**Important note for App Store Connect:** Although user content (notes, reports, messages) is collected and linked to identity, it is **stored encrypted to its readers**: the author or assigned volunteer, the hub's administrators, and any role the organization gives access. The app developer has no key, and the server keeps none. Text messages exchanged with outside services pass through the server and the provider in readable form. This should be disclosed in the app's description and privacy policy. Apple does not currently have a "E2EE" exemption for this label, so mark as "Linked to Identity: Yes" and add an explanatory note in the privacy policy URL.

#### Identifiers

| Attribute | Value |
|-----------|-------|
| Data Type | Device ID (`NSPrivacyCollectedDataTypeDeviceID`) |
| Collected | Yes — APNs push token is stored server-side for push delivery |
| Linked to Identity | Yes |
| Used for Tracking | No |
| Purpose | App Functionality — push token used to deliver incoming call notifications |

| Attribute | Value |
|-----------|-------|
| Data Type | User ID (`NSPrivacyCollectedDataTypeUserID`) |
| Collected | Yes — Ed25519 public key serves as the user identifier (WebSocket-compatible) |
| Linked to Identity | Yes |
| Used for Tracking | No |
| Purpose | App Functionality — user identity for authentication and E2EE key wrapping |

#### Usage Data

| Attribute | Value |
|-----------|-------|
| Data Type | Product Interaction (`NSPrivacyCollectedDataTypeProductInteraction`) |
| Collected | Yes — audit log records call events, note creation, admin actions |
| Linked to Identity | Yes — audit log entries are attributed to the acting user |
| Used for Tracking | No |
| Purpose | App Functionality — tamper-evident audit log for organizational accountability |

#### Diagnostics

| Attribute | Value |
|-----------|-------|
| Data Type | Crash Data (`NSPrivacyCollectedDataTypeCrashData`) |
| Collected | Only if the user turns crash reporting on (off by default) — reports go to the host named in the hub's Sentry DSN |
| Linked to Identity | No — crash reports are anonymized |
| Used for Tracking | No |
| Purpose | App Functionality — crash diagnosis and stability improvements |

| Attribute | Value |
|-----------|-------|
| Data Type | Performance Data (`NSPrivacyCollectedDataTypePerformanceData`) |
| Collected | Yes — performance diagnostics |
| Linked to Identity | No — performance data is not linked to individual users |
| Used for Tracking | No |
| Purpose | App Functionality — app stability and performance monitoring |

#### Sensitive Info

| Attribute | Value |
|-----------|-------|
| Data Type | Audio Data (`NSPrivacyCollectedDataTypeAudioData`) |
| Collected | Yes — live call audio travels over the call, and speech recognition turns microphone audio into text |
| Linked to Identity | Yes — transcripts associated with call records |
| Used for Tracking | No |
| Purpose | App Functionality — calls, and speech-to-text on the device; audio is not sent to a speech recognition server |

| Attribute | Value |
|-----------|-------|
| Data Type | Phone Number (`NSPrivacyCollectedDataTypePhoneNumber`) |
| Collected | Yes — admin-entered contact records may include phone numbers |
| Linked to Identity | Yes — contact record associated with caller |
| Used for Tracking | No |
| Purpose | App Functionality — caller contact directory; stored E2EE on the hub |

**Note:** Caller phone numbers arriving via telephony webhooks are HMAC-hashed server-side before any app-level processing. The app itself stores phone numbers only in explicitly created contact records.

---

### Required Reason APIs

| API | Reason Code | Purpose |
|-----|-------------|---------|
| NSUserDefaults (`@AppStorage`) | CA92.1 | Storing user preferences (language, auto-lock timeout, theme) |
| File timestamps | C617.1 | Ordering the crash logs in the app's own container |

The bundled Linphone frameworks have their own manifests in `apps/ios/FrameworkPrivacy/`, which the build copies into
each framework. `apps/ios/scripts/release-readiness.py` checks a built app's binaries against all of them.

---

### Permission prompts

The English text is in `apps/ios/Sources/App/Info.plist`; every locale is generated from `packages/i18n`
(`packages/i18n/tools/ios-permission-prompts.json` maps each key). The app neither asks for nor uses location. Its
location purpose string is there because the bundled calling library refers to location services, and App Store Connect
requires a string for that. The app does not use the camera and declares no camera permission.

---

## Export Compliance (BIS / EAR)

### Summary

The app uses non-exempt encryption for protecting user-generated content. The correct compliance path is **self-classification** under EAR License Exception ENC.

### Encryption Used

| Algorithm | Usage | Key Length |
|-----------|-------|------------|
| HPKE (RFC 9180): X25519, HKDF-SHA256, AES-256-GCM | Wrapping content keys for E2EE notes, reports, messages | 256-bit |
| X-Wing (ML-KEM-768 with X25519) | Hybrid key encapsulation suite in the crypto crate | 256-bit |
| AES-256-GCM | Symmetric encryption of content and stored keys | 256-bit |
| Ed25519 | Digital signatures (authentication, device records) | 256-bit |
| X25519 | Key agreement | 256-bit |
| Argon2id | Deriving the key that protects device keys from the PIN | — |
| HKDF-SHA256, SHA-256, HMAC-SHA256 | Domain-separated key derivation and integrity | — |
| TLS, SRTP | Transport, including the bundled Linphone SDK and its Mbed TLS | — |

The application-level cryptography is the `packages/crypto` Rust crate, built on public libraries (`hpke`, `x-wing`,
`aes-gcm`, `ed25519-dalek`, `x25519-dalek`, `argon2`, `hkdf`, `sha2`, `hmac`). No proprietary algorithms.

### EAR Classification

**ECCN:** 5D002.c.1 — Software specially designed or modified to use cryptography employing digital techniques performing any cryptographic function other than authentication or digital signature.

**License Exception ENC (740.17(b)(1)):**
The app qualifies for License Exception ENC as:
- Uses only standard, publicly-available cryptographic algorithms (the table above)
- Intended for mass-market distribution (App Store)
- Not for military or government restricted use
- Full source code is publicly available (AGPL-3.0 at github.com/Llamenos-Hotline/llamenos-platform)
- Encryption is for protecting user data, not for circumventing government access

**Self-classification report recipients:**
- BIS: `crypt@bis.doc.gov`
- NSA ENC: `enc@nsa.gov`

Include in the report:
- Product name: Llamenos
- ECCN: 5D002.c.1
- License Exception: ENC (740.17(b)(1))
- Algorithms: as in the table above
- Purpose: End-to-end encryption of crisis hotline coordination data
- Distribution: iOS App Store (public, mass-market)

### App Store Connect Questionnaire Answers

When completing the export compliance questionnaire in App Store Connect:

| Question | Answer |
|----------|--------|
| Does your app use encryption? | Yes |
| Does your app qualify for any of the exemptions? | No (content encryption goes beyond authentication/HTTPS) |
| Does your app implement any standard encryption algorithms? | Yes |
| Is your app classified under EAR Category 5 Part 2? | Yes — ECCN 5D002 |
| Does your app qualify for License Exception ENC? | Yes — 740.17(b)(1) |

**`ITSAppUsesNonExemptEncryption`** is set to `YES` in `apps/ios/Sources/App/Info.plist`.

**`ITSEncryptionExportComplianceCode`**: Enter the ERN (Encryption Registration Number) or self-classification reference once the BIS filing is acknowledged.

---

## Review Notes for Apple App Review

```
Thank you for reviewing Llamenos.

WHAT THIS APP DOES

Llamenos is a secure crisis response coordination app for nonprofit and community organizations
that operate telephone hotlines. It allows volunteers to:
  - Answer calls to their organization's hotline number while the app is open
  - Write end-to-end encrypted notes during and after calls
  - Submit structured case reports (also E2EE)
  - Manage shifts and availability
  - Coordinate via encrypted messaging with admins

The app connects to a self-hosted server ("hub") operated by the user's organization. There
is no central Llamenos server — each organization runs its own infrastructure. Volunteers
must be invited by a hub administrator to use the app.

HOW TO TEST

We have configured a test hub for review purposes:

  Hub URL:                  [TO BE FILLED IN BEFORE SUBMISSION]
  Volunteer account:        [TO BE FILLED IN — invite link or pre-provisioned credentials]
  Admin account:            [TO BE FILLED IN — admin account login]
  Test PIN:                 [TO BE FILLED IN]

Testing flow (volunteer):
  1. Open the app and enter the Hub URL
  2. Select "Create New Identity" and set a PIN when prompted
  3. Accept the invite to join the hub (link provided above, or admin can send it)
  4. The Dashboard shows shift status and quick actions
  5. Navigate to Notes tab to create or view encrypted notes
  6. Navigate to Cases to view case management
  7. Navigate to Settings to see security configuration

Testing flow (admin):
  1. Log in with the admin account credentials above
  2. Access the Admin Panel from Settings → Admin Panel
  3. View volunteer management, shift configuration, and audit logs

NOTE: Live telephony (receiving actual calls) requires a telephony provider configured on
the hub. For review purposes, all app features except receiving a live incoming call are
fully testable. The review instance has sample notes and case records pre-loaded.

END-TO-END ENCRYPTION EXPLANATION

Notes, transcripts, case reports and in-app messages written in the app are encrypted on the
device before they are sent to the server, using HPKE (RFC 9180) — the same standard used
in modern TLS. They are encrypted to their readers, including the hub's administrators, and
the server stores ciphertext it holds no key for. This is why the app requires a PIN on first
launch: the PIN protects the device's encryption key stored in iOS Keychain. The app developer
cannot read the content of any encrypted data.

Phone calls are not end-to-end encrypted. Text messages exchanged with outside services, and
voicemail that the hub transcribes, are readable by the server before it encrypts or
forwards them.

CALLS AND THE MICROPHONE

Calls ring while the app is open. This build does not use PushKit or CallKit.

The microphone permission is requested for calls and for optional speech-to-text:
  "Llamenos uses the microphone for calls, and to turn speech into text on this device."
Speech recognition runs on the device; audio is not sent to a speech recognition server.

LOCATION

The app does not ask for or use location. A location purpose string is present only because the
bundled calling library refers to location services.

NETWORK ACCESS

The app talks to the hub URL that the organization's administrator configures, and to the
call servers (SIP, STUN and TURN) that the hub names for it. Notifications arrive through
Apple's push service. If the user turns on crash reporting (off by default), crash reports
may be sent to the host named in the hub's Sentry DSN. No request goes to a server run by
the Llamenos project unless the organization configures one.

OPEN SOURCE

Full source code: https://github.com/Llamenos-Hotline/llamenos-platform

Contact during review: support@llamenos.org
```

---

## Screenshot Specifications

### Required Sizes

| Device | Dimensions | Notes |
|--------|-----------|-------|
| 6.9" display (iPhone 16 Pro Max) | 1320×2868 px | **Required** |
| 6.7" display (iPhone 16 Plus, 15 Plus, 14 Plus) | 1290×2796 px | Covers 6.7" requirement |
| 6.5" display (iPhone 14 Plus, 13 Pro Max, 12 Pro Max) | 1284×2778 px | Required if 6.9" not provided |
| 5.5" display (iPhone 8 Plus) | 1242×2208 px | Required for older device support |
| iPad 12.9" 3rd gen | 2048×2732 px | Required if iPad is declared |

**For v1 (iPhone-only):** Minimum required sizes are **6.9"** (1320×2868) and/or **6.7"** (1290×2796). Apple accepts the same screenshot set for both 6.9" and 6.7" display sizes if they are the same dimensions — provide 1290×2796 as the base.

### Recommended Screenshot Sequence

1. **Login / Onboarding** — Hub URL entry screen with security tagline
   - Overlay text: "Your hub. Your data. Your infrastructure."

2. **Dashboard (on-shift)** — Hero card showing active shift, activity metrics, quick actions grid
   - Overlay text: "Always ready when your community calls"

3. **Incoming Call** — the in-app incoming call screen
   - Overlay text: "Calls routed to all on-shift volunteers simultaneously"

4. **Note-taking** — Encrypted note editor during or after a call, showing the lock/encryption indicator
   - Overlay text: "End-to-end encrypted. The server cannot read your notes."

5. **Case Management** — Template-driven case report with custom fields filled in
   - Overlay text: "Template-driven case records with custom fields"

6. **Conversations** — E2EE messaging thread between volunteer and admin
   - Overlay text: "Encrypted messaging with your team"

7. **Settings / Security** — Showing encryption status, auto-lock, emergency wipe options
   - Overlay text: "Military-grade security built for crisis response"

8. **Admin Panel** (optional — show admin capability)
   - Overlay text: "Full admin control — volunteer management, audit logs, ban lists"

### Screenshot Technical Notes

- Use iPhone 16 Pro Max simulator or device for capture
- Status bar: Set to 9:41 AM with full signal/battery for clean appearance
- Use `xcrun simctl status_bar <device_id> override --time "9:41"` to set simulator time
- Dark mode recommended for most screens (matches app branding)
- Do NOT include personally identifiable information in sample data
- All sample note content should be placeholder crisis response text
- `ScreenshotAuditTests` takes the screens; `scripts/extract-ios-screenshots.sh` documents the command

---

## URLs

**Privacy Policy:** `https://llamenos.org/privacy`
*(Must be live and accessible without login before submission)*

**Support URL:** `https://llamenos.org/support`
*(Must include contact information)*

**Marketing URL:** `https://llamenos.org`

---

## Fastlane Metadata

`bundle exec fastlane release` uploads the files in `apps/ios/fastlane/metadata/en-US/` with the binary; see the
[iOS release runbook](runbooks/ios-release.md).

---

## Notes for Legal Review Before Submission

- [ ] Confirm privacy policy URL is live and accessible: `https://llamenos.org/privacy`
- [ ] Confirm support URL is live: `https://llamenos.org/support`
- [ ] Confirm "Llamenos" is acceptable as app name (no trademark conflicts)
- [ ] Confirm contact email addresses (`support@llamenos.org`, `privacy@llamenos.org`) are active
- [ ] File BIS self-classification report to `crypt@bis.doc.gov` and `enc@nsa.gov`
- [ ] Enter ECCN 5D002 and License Exception ENC in App Store Connect export compliance
- [ ] Confirm test hub URL and credentials are ready for App Review team
- [ ] Confirm AGPL-3.0 license acknowledgment in Settings → About links to full license text
- [ ] Verify `ITSAppUsesNonExemptEncryption = YES` is in `Info.plist`
- [ ] Verify app icon has no alpha channel (1024×1024, fully opaque, sRGB/P3)
- [ ] Check the permission prompts and main screens in the languages your testers use
- [ ] Test full app flow on physical iOS device (not just simulator)
- [ ] Ensure test hub instance will remain running for 2–4 weeks during review

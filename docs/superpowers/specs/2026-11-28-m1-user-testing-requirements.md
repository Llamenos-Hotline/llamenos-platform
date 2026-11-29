# M1 user testing: requirements for the first wave

**Date:** 2026-11-28 · **Milestone:** M1 (single-device pilot, due 2026-12-07) · **Planning index:** #2988, #1613
**Companion:** the tester-facing guide is `docs/INTERNAL_TESTING.md` (#735). This spec says what has to be
true before a wave starts, what testers check and what counts as passing, how findings become issues, and
when the wave is done. The guide says how a tester does it.

## 1. What the first wave is

| | Decision (2026-11-28) |
|---|---|
| Release | The M1 single-device pilot, on the **staging** deployment |
| Testers | The team, fewer than 5 people, one device each |
| Platforms | **Android**, **Windows desktop**, **Linux desktop**. iOS and macOS are a later wave (#741, #744–#747 stay in *First release*) |
| Install | From the `android-v*` and `desktop-v*` GitHub Releases. The self-hosted updater (#714, #715, #719) is not used |
| Calls and messages | **Simulated** to start, through the in-app admin Test tools (#3162). No audio and no carrier. Real calls through our own Asterisk come in a later wave |
| Feedback | The team's existing channel. Findings become GitHub issues (§6) |
| Data | Fictional only, and the deployment is reset freely (#3068) |

It is an internal testing release (#1695). That relaxes **polish**, never **architecture**. A rough screen is
acceptable. An envelope its intended reader can't open, plaintext where the spec says ciphertext, or a wipe
that leaves data behind is not, and gets filed as a defect even in this wave.

## 2. Entry criteria: what must be true before the wave starts

Each item is an issue; the wave starts when all of them are closed on `main` and in a release build.

| # | Requirement | Issue |
|---|---|---|
| E1 | A volunteer with no call preference set is rung in the app, on every client. In-app is the default, and every client has the setting | #2193 |
| E2 | An admin can simulate an incoming call, a caller hang-up, a voicemail and an inbound message **from the app**, with no API calls | #3162 |
| E3 | An Android invite link opens onboarding | #766 |
| E4 | The tester guide covers each first-wave platform and uses the Test tools (E2) | #735, follow-up in #3162 |
| E5 | Android dictation never falls back to a cloud recogniser, and desktop transcription doesn't fetch a model at runtime | #2951 (PR #3099) |
| E6 | Staging runs a build cut after E1–E5, on fresh data. An admin account exists as a hub **founder**: admins come only from founding or promotion, never from an invite alone (#2963, decision 8) | — |

**Not entry criteria for this wave:**
- desktop in-app audio (#1770, PR #3010) and real carrier calls (#1316, #1319). Both stay in M1, but simulated calls carry no audio;
- multi-device and desktop messaging, which are M2 by decision (#1695).

## 3. What testers check

Each scenario names the platforms it runs on and the result that counts as **pass**. Every scenario uses
invented details only. "Admin" means a tester acting as the hub founder or a promoted admin, on desktop.

| # | Scenario | Platforms | Pass |
|---|---|---|---|
| T1 | **Install and first run** from the GitHub Release | A, W, L | The app installs and opens, and the install steps match the guide. Windows SmartScreen and Android "unknown apps" are as described |
| T2 | **Join by invite:** the admin invites the tester and the tester opens the link | A (deep link), W, L | Onboarding opens. After setting a PIN, the tester sees "waiting for an admin to confirm" until an admin device signs them in (#3133), then the app becomes usable without a restart |
| T3 | **Lock and unlock** with the PIN, including after the app is killed | A, W, L | A wrong PIN is refused, the right one opens the app, and no content is visible before unlock |
| T4 | **Shifts:** the admin puts the tester on a shift, and the tester finds it | A, W, L | The shift shows the right time, in the hub's time zone. Editing shifts on a phone is out of scope (#2625) |
| T5 | **Receive a simulated call** while on shift | A (app closed as well as open), W, L (app open) | It rings within 5 seconds of the admin's action. Every on-shift tester device rings at once |
| T6 | **Answer it and write a note** | A, W, L | The answer connects to the right call, and the note saves. The admin, and only those who should, can read the note on another platform |
| T7 | **Answered by someone else:** two testers are rung and one answers | any two | The other sees "answered by someone else" within 2 seconds and stops ringing. It's never a silent failure (#1103) |
| T8 | **Caller hangs up** before answer, and **voicemail** | A, W, L | Ringing stops on every device. The voicemail appears for admins only, and plays nothing (simulated) |
| T9 | **Simulated inbound message** to a hub conversation | A | The message appears in the conversation, and the tester can reply. The reply is recorded as delivered (simulated). Desktop messaging is M2 |
| T10 | **Call preference:** the tester switches between in-app, phone and both | A, W, L | The setting saves and the next simulated call follows it. With "phone" and no number on file, the app says why it won't ring |
| T11 | **Exploratory:** contacts, cases, reports and events, as each client offers them | A, W, L | Anything that looks wrong gets filed. These aren't gated in this wave |

A = Android, W = Windows desktop, L = Linux desktop.

## 4. Security and privacy checks the team runs during the wave

These are checked by the team during the wave, not by unit tests. Each one that fails gets filed as a defect
with the `security` or `privacy` label.

- **S1:** a note or message written on one platform opens on another platform for its intended readers, and **not** for a tester who isn't one (for example, a volunteer who wasn't on the call).
- **S2:** after a tester is removed from the hub, their device can't read anything written afterwards, and the app tells them they were removed.
- **S3:** nothing secret appears in the app's visible errors, in Android's `adb logcat`, or in desktop logs: no keys, PINs, recovery material, SIP or TURN credentials, or decrypted note text.
- **S4:** a reset of the deployment leaves no tester data behind on the server: the admin reset (#725) is followed by a fresh login.

## 5. Data and conduct rules for testers

- **Fictional data only:** use 555-01xx numbers and invented names and details. The guide's "one rule" is that nothing real is ever typed in.
- **No screenshots of decrypted content** in the team channel. Describe it instead.
- **What never goes in a report:** keys, PINs or recovery material.

## 6. From a finding to an issue

1. **Report in the team channel** with the platform, app version, time (UTC), steps and what happened versus what was expected, as the guide says.
2. **The person running the session files it** as a GitHub issue within a day, stripped of anything about the reporter (devices, accounts, whereabouts), with:
   - a `[wave 1]` title prefix (a title prefix, not a new label: labels are defined in `.github/labels.yml`, which is supply chain);
   - the client's lane label, or `lane:shared` when more than one platform is affected (one lane label only);
   - `security` or `privacy` when it's a §4 failure.
3. **Triage:** planning places each issue the same day:
   - an entry-criteria regression reopens its E-item;
   - a defect in an M1 flow goes to M1;
   - polish goes to a later milestone. It's moved, never closed for scope.

## 7. Exit criteria: when the wave is done

- Every scenario T1–T10 has passed on each platform it names, on one release build, by at least two testers between them.
- Every §4 check has been run, and none has an open failure.
- Every finding is filed and triaged, and no M1-milestone defect from the wave is open, or each open one has an owner and a date.

The wave's result is written as one comment on #1613: the build tested, who ran which platforms (counts only), and the issues filed.

## 8. The waves after this one

| Wave | Adds | Needs first |
|---|---|---|
| 2 | Real calls with audio on desktop and Android, through our Asterisk and a SIP trunk | #1770 (PR #3010), #1316, #1319, carrier setup |
| 3 | iOS and macOS | #741, #744–#747; iOS distribution outside the App Store (decided 2026-11-28) |
| 4 | Multi-device, desktop messaging, linking and recovery (M2) | #2974 stages 1–2, K-E, V-B (#1188) |
| Real use | After M2, with reviewed translations | #3163 (native-speaker review), and the rest of M2 |

## 9. Open items

- **Session cadence:** how often to run a session, and how long each wave lasts. These aren't decided. The exit criteria above don't depend on them.
- **Wave-2 carrier:** which SIP trunk and test numbers to use. That is an operator setup step, not recorded in this repo.

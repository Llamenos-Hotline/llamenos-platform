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
| Calls and messages | **Real calls** through the self-hosted PBX, SIP edge and TURN are the default pathway, once E7 holds (T12–T16). Calls simulated from the in-app admin Test tools (#3162) and **simulated** messages stay for checks that need no carrier |
| Feedback | The team's existing channel. Findings become GitHub issues (§6) |
| Data | Fictional only, and the deployment is reset freely (#3068) |

*Amended by #3813:* carrier calls move into wave 1. The calls row above previously read "simulated, no audio, no carrier" with real calls in a later wave. The carrier pathway is now the default for this wave, gated by E7.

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
| E6 | Staging runs a build cut after E1–E5 and E7, on fresh data. An admin account exists as a hub **founder**: admins come only from founding or promotion, never from an invite alone (#2963, decision 8) | — |
| E7 | Carrier calls go live only once **both** are closed on `main` and in a release build: the SIP edge no longer trusts the carrier header from any source that can reach the PBX (#3579), and the carrier allowlist has one writer (#3240). T12–T16 do not run before this holds | #3579, #3240 |

**Not entry criteria for this wave:**
- desktop in-app audio (#1770, PR #3010). It stays in M1, and the desktop audio checks are T14's platform note. Simulated calls carry no audio;
- real carrier calls are no longer excluded: they are wave 1 and gated by E7 (§1);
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
| T12 | **Ring in-app from a real call:** a caller dials the hotline number while testers are on shift. Needs E7 | A (app closed as well as open), W, L (app open) | Every on-shift device set to in-app rings within 5 seconds of the caller hearing ringback. Ringing stops on every device when one tester answers (T7) |
| T13 | **Audible IVR:** the caller hears the hotline greeting and every prompt before the call is routed. Needs E7 | The caller's phone; the app platforms are not involved | The caller hears the full greeting and each prompt in the hub's language, with no silence, clipping or dropout, before ringing starts. A silent or cut-off prompt fails |
| T14 | **Two-way audio over TURN:** a tester and the caller talk for two minutes. Needs E7 | A; W and L once desktop in-app audio (#1770) is in the release build | Both sides hear each other for the full two minutes, with no one-way audio and no silence longer than 3 seconds. The media for the call goes through the TURN relay, as the operator-side TURN logs for that call show |
| T15 | **Both hang-up directions:** on one call the caller hangs up; on another the tester hangs up. Needs E7 | A, W, L | Caller hang-up: ringing and the in-call screen end on every tester device within 3 seconds. Tester hang-up: the caller's phone disconnects within 3 seconds. The note from either call stays readable to its author |
| T16 | **Voicemail, real:** no tester answers and the caller leaves a message. Needs E7 | A, W, L (playback as admin on desktop) | The caller hears the voicemail greeting and leaves a message, which ends when the caller hangs up. The voicemail appears within 60 seconds for admins, and an admin can play it back. No volunteer device shows it |

A = Android, W = Windows desktop, L = Linux desktop.

*Amended by #3813:* T12–T16 are the carrier scenarios that E7 gates. T8's voicemail and caller hang-up remain the simulated versions. The 60-second and 3-second bounds are the pass thresholds for this wave.

## 4. Security and privacy checks the team runs during the wave

These are checked by the team during the wave, not by unit tests. Each one that fails gets filed as a defect
with the `security` or `privacy` label.

- **S1:** a note or message written on one platform opens on another platform for its intended readers, and **not** for a tester who isn't one (for example, a volunteer who wasn't on the call).
- **S2:** after a tester is removed from the hub, their device can't read anything written afterwards, and the app tells them they were removed.
- **S3:** nothing secret appears in the app's visible errors, in Android's `adb logcat`, or in desktop logs: no keys, PINs, recovery material, SIP or TURN credentials, or decrypted note text.
- **S4:** a reset of the deployment leaves no tester data behind on the server: the admin reset (#725) is followed by a fresh login.

## 5. Data and conduct rules for testers

- **Fictional data only:** use 555-01xx numbers and invented names and details. The guide's "one rule" is that nothing real is ever typed in.
- **Carrier numbers are operator-side.** The hotline number and any test SIM number used for T12–T16 are provider-issued and are never written into a report, issue, screenshot or this spec.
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

- Every scenario T1–T10 and T12–T16 has passed on each platform it names, on one release build, by at least two testers between them. T12–T16 run only after E7 holds.
- Every §4 check has been run, and none has an open failure.
- Every finding is filed and triaged, and no M1-milestone defect from the wave is open, or each open one has an owner and a date.

The wave's result is written as one comment on #1613: the build tested, who ran which platforms (counts only), and the issues filed.

## 8. The waves after this one

| Wave | Adds | Needs first |
|---|---|---|
| 2 | Real-call work beyond wave 1. Carrier calls are wave 1 (§1, E7, T12–T16) | #1770 (PR #3010), #1316, #1319, carrier setup |
| 3 | iOS and macOS | #741, #744–#747; iOS distribution outside the App Store (decided 2026-11-28) |
| 4 | Multi-device, desktop messaging, linking and recovery (M2) | #2974 stages 1–2, K-E, V-B (#1188) |
| Real use | After M2, with reviewed translations | #3163 (native-speaker review), and the rest of M2 |

## 9. Open items

- **Session cadence:** how often to run a session, and how long each wave lasts. These aren't decided. The exit criteria above don't depend on them.
- **Carrier:** which SIP trunk and test numbers to use. That is an operator-side setup step, not recorded in this repo. It is needed for wave 1 now that carrier calls are in it (E7, §5).

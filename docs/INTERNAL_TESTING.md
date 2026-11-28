# Internal testing guide

For the people trying the Llámenos app on the **staging** server before it is used
for real. You do not need to know how to code or use a terminal. The one optional
terminal step (checking a download) is marked **optional**.

**Who this wave is for:** the team (fewer than five people), each on their own
device. This wave covers **Android** and **Windows / Linux desktop**. iPhone and Mac
come in a later wave; see [Later waves](#later-waves).

## Before you start: what this is, and the one rule

> **This is a test system. Never enter real caller information, real names, real
> phone numbers or anything from a real case.** Use made-up details only. The
> staging server is wiped from time to time, and everything on it, accounts
> included, is lost when that happens.

There are no real calls on staging. Every call you see is a **simulated** one that
an admin triggers for you.

Your admin gives you these three things. Write them down before you begin:

| What | Where it is used |
|---|---|
| **Staging address**: `https://<staging address>` | Typed into the app so it talks to the test server (step 3) |
| **Push relay address**: `https://push.<staging domain>` | Android only, typed into the ntfy app (step 2) |
| **Invite link**: starts with `llamenos://hub-invite?code=` | Creates your account (step 4) |

If you were not given a staging address, ask. Do **not** guess one, and do **not**
use the hosted production address (`api.llamenos-hotline.org`).

## 1. Install the app

### Android (phone or tablet)

1. On the phone, open the browser and go to the project's releases page:
   `https://github.com/Llamenos-Hotline/llamenos-platform/releases`
2. Find the newest release whose title ends in **Android** (for example
   "0.21.25 Android"). Tap **Assets** and download **`app-release.apk`**.
3. Open the downloaded file. Android will say it cannot install apps from this
   source. Tap **Settings** and switch on **Allow from this source** (it is called
   "Install unknown apps"). Go back and tap **Install**.
   This app is not in the Play Store yet, which is why Android asks.
4. Do not open the app yet. Do step 2 first.

### Windows

1. On the releases page above, find the newest release whose title ends in
   **Desktop**. Download **`Hotline_<version>_x64-setup.exe`**. (The `.msi` file also
   works; the `.exe` is simpler.)
2. Double-click the downloaded file. Windows will show a blue box: **"Windows
   protected your PC"**, publisher **"Unknown publisher"**. This is expected,
   because the installer is not yet signed with a paid Microsoft certificate. It does
   not mean the file is damaged.
3. Click **More info**. A **Run anyway** button appears. Click it.
4. Follow the installer (Next, Next, Finish). Do not open the app yet; go to step 3.

### Linux

1. On the releases page, open the newest release whose title ends in **Desktop**.
2. Download the file for your system:
   - Ubuntu, Debian, Mint: **`Hotline_<version>_amd64.deb`**. Double-click it and
     choose **Install**.
   - Fedora: **`Hotline-<version>-1.x86_64.rpm`**. Double-click it and choose
     **Install**.
   - Anything else: **`Hotline_<version>_amd64.AppImage`**. Right-click the file →
     **Properties** → **Permissions** → tick **Allow executing file as program**,
     then double-click it.

### Optional: check that your download is genuine

Skip this unless you want to. It needs a terminal. Download **`CHECKSUMS.txt`** from
the same release, put it in the same folder as the installer, and run:

```
sha256sum -c CHECKSUMS.txt --ignore-missing
```

You want to see `OK` next to your file. The desktop installers are also signed with
the project's minisign key, whose ID is **`C8279C12F39DD35B`**; the exact verify
commands are in that release's notes. If the check says `FAILED`, delete the file
and tell the team. Do not install it.

## 2. Android only: let the phone ring

Android phones here have no Google push service by design. Incoming-call alerts
travel through a small relay run by the project, and you need an app called **ntfy**
to receive them. **Without this step your phone will never ring.**

1. Install **ntfy** from F-Droid or the Play Store.
2. Open ntfy → **Settings** → **Default server**, and enter the **push relay
   address** from the table above (`https://push.<staging domain>`).
   **Do not leave it on `ntfy.sh`.** That is somebody else's public server.
3. Later, inside Llámenos, choose **ntfy** as the push service and register, if the
   app offers it. Step 5 (the simulated call) is what proves this worked.

## 3. Point the app at staging

The app must be told which server to use. If it is left alone it contacts the
production server instead.

- **Desktop (Windows / Linux):** the first time you open the app it asks for a
  server address. Enter the **staging address** (it must start with `https://`) and
  continue. To change it later, use the server-address setting in the app.
- **Android:** the sign-in screen has a **Hub URL** box. Enter the **staging
  address** there.

## 4. Get your account

You get an account from an **invite link** that an admin creates for you. You cannot
sign yourself up.

1. Open the invite link on the device you are setting up. The app opens on its
   own and begins setting up your account. If nothing happens, make sure the app is
   installed first and try the link again.
2. Choose a **6-digit PIN**. It protects your keys on this device. Enter it twice.
3. The app shows a **recovery key**. Write it down on paper or save it in a password
   manager. Tick the box to confirm. **If you lose your PIN and this key, nobody can
   recover your account**, not even the admins. (This is a test account, so the
   cost of losing it is only re-inviting you.)
4. **An admin must be online for the last step.** Until an admin signs you in, the
   app shows that it is waiting for an admin. Tell the admin you have joined and
   wait a few minutes; this is normal, not a fault.

The invite link works once. If it says "already used" or "expired", ask for a new
one.

## 5. Your test charter

Work through this list. It should take about 30 minutes. Write down anything that
surprised you, even if it is small.

1. **Open the app and sign in** with your PIN. Does it open? Is anything confusing?
2. **Look at the schedule.** Find the schedule or shifts screen. Are you on one? Is
   it clear when?
3. **Receive a simulated call.** Ask an admin to **send a test call** to your account
   and tell them when you are ready. Your phone or computer should show an incoming
   call.
   - On **Android**, the phone should ring even if the app is closed. If it does not,
     see [Problems](#when-something-goes-wrong).
   - On **desktop**, keep the app open.
4. **Answer it.** The simulated caller is made up; there is no real audio.
5. **Write a note** about the call. Use invented details only.
6. **Be answered by someone else.** If two testers are online at the same time, ask
   the admin to ring both of you. The first person to answer takes the call. The
   other sees that it was **answered by someone else**. That is correct behaviour,
   not an error.
7. **Lock and unlock** the app with your PIN.

## 6. Report a bug

You do not need to fix anything. A report that says what you did and what you saw
is the most useful thing you can send.

1. Go to
   `https://github.com/Llamenos-Hotline/llamenos-platform/issues/new?template=bug_report.yml`
   and sign in to GitHub. (No GitHub account? Send the same information to the team
   in the channel your admin gave you.)
2. Fill in **Platform** (Android or Desktop), **What happened?** and **Expected
   behavior**.
3. In **Environment**, give: your **device and system** (for example "Pixel 7,
   Android 15" or "Windows 11"), the **app version** (the number in the file name you
   installed, such as `0.21.25`), and the **time** it happened.

**Include:** the platform, the version, the time, the steps you took, what you saw,
and what you expected.

**Never include:** your PIN or recovery key; the invite link; screenshots of
decrypted case data or notes; any real person's details. A screenshot of an error
message on its own is fine. If you are not sure whether a screenshot is safe, describe it
in words.

A security problem (something that could expose data) should not go in a public
issue. Use the project's private security advisory form instead:
`https://github.com/Llamenos-Hotline/llamenos-platform/security/advisories/new`

## When something goes wrong

| What you see | What to do |
|---|---|
| Android never rings | Check ntfy's **Default server** is the staging relay (step 2) and that you registered ntfy inside Llámenos. Phone battery settings may also put apps to sleep; set both apps to "unrestricted". Then report it. |
| "Windows protected your PC" | Expected: click **More info**, then **Run anyway** (step 1). |
| Waiting for an admin | Expected until an admin signs you in. Ask one to check. |
| Invite says used or expired | Ask the admin for a fresh invite. |
| "Hub URL must use HTTPS" | Add `https://` to the start of the address. |
| App cannot reach the server | Check the staging address for typos, and that you are not using the production address. Then ask whether staging is up. |
| Everything is gone | Staging is wiped from time to time. Ask for a new invite. |

## Later waves

- **iPhone:** install through a **TestFlight** invitation (there is no file to
  download). Incoming calls ring only while the app is open on screen; call alerts
  in the background are not built yet.
- **Mac:** there is no macOS build yet, because it cannot be Apple-signed.

## Notes for the admin who runs a session

- The test-call action is an admin API call (needs the telephony settings
  permission, on a hub using the mock provider). See
  `apps/worker/routes/simulated-telephony.ts`. There is no button in the apps yet.
- The staging server's setup is in [`deploy/staging.md`](deploy/staging.md) and the
  push relay's in [`../deploy/PUSH_NOTIFICATIONS.md`](../deploy/PUSH_NOTIFICATIONS.md).
- Give each tester the staging address, the push relay address and a fresh invite.

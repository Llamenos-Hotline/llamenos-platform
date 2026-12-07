---
title: In-app calling
description: Let volunteers answer hotline calls inside the Llámenos app, over your own SIP edge. What it needs, what volunteers turn on, and what is not supported.
nav:
  section: telephony
  order: 6
  label: "In-app calling"
  parent: deploy/providers
---

In-app calling lets a volunteer answer a hotline call inside the Llámenos app instead of on their personal phone. Their phone number is not dialled, and it never reaches the caller or the telephony provider.

In-app calling runs over **your own SIP edge**. The app registers with the PBX you host, over SIP/TLS, and call audio is relayed through your own TURN server. It does not go through a telephony provider's browser or client SDK.

## What is supported

In-app calling works only when your hotline's telephony provider is **[Asterisk](/docs/deploy/providers/asterisk)**, your own self-hosted PBX, with the SIP edge deployed beside it. The server issues each volunteer their own SIP identity on that PBX. The identity is revoked when the volunteer leaves the hub or their account is deleted.

For any other provider (Twilio, SignalWire, Vonage, Plivo and the rest), the server refuses to issue an in-app credential. It would be one shared trunk credential for every volunteer, and the provider would see each volunteer's IP address and online status. Calls on those providers ring volunteers' phones only.

### Which apps

| App | In-app calling |
|---|---|
| Desktop (Linux, macOS, Windows) | Yes, in desktop builds that include the voice SDK. A build without it reports in-app audio as unavailable, and calls ring the volunteer's phone. |
| Android | Yes. The app registers when the volunteer clocks in. |
| iOS | Yes, while the app is running. Ringing on the lock screen is not supported yet. |

The app registers once per device, not per hub, and it covers every hub the volunteer belongs to. A call from any of those hubs rings in the app, whichever hub is open on screen.

### What is not supported

- **Provider browser SDKs.** There is no browser calling through Twilio, SignalWire, Vonage or Plivo. The app has no provider voice SDK, and the admin settings no longer have the WebRTC switch, API Key SID, API Key secret or TwiML App SID fields. If you saved them in an earlier release, the server deletes them from its stored provider settings when it starts. That does not revoke the key at your provider, so revoke it in the provider's console.
- **Calling from a web browser tab.** The desktop app is a native app. There is no browser or PWA version.
- **Provider-hosted audio for a non-Asterisk provider.** In-app audio needs the Asterisk PBX and the SIP edge, as above.

## What you deploy

In-app calling needs three things on your own host. The Docker Compose `asterisk` and `telephony` profiles provide them, and the Ansible playbooks have a role for each:

1. **Asterisk** as the PBX, driven by the `sip-bridge` with `PBX_TYPE=asterisk`. See the [Asterisk setup guide](/docs/deploy/providers/asterisk).
2. **The SIP edge (Kamailio)**, which accepts the app's SIP/TLS registrations on port 5061. Its certificate's public half is published to clients through the authenticated API, so you do not need a public certificate for it.
3. **A TURN relay (CoTURN)**, so a volunteer behind a strict NAT or a UDP-blocking network can still connect.

Then set:

- `SIP_REGISTRAR_SECRET`: the master secret every volunteer's SIP password is derived from. With it empty, the server refuses to issue in-app credentials.
- `TURN_SECRET` and `TURN_HOST`: the secret for the time-limited TURN credentials, and the address the apps use to reach the relay. The telephony profile refuses to start with the secret empty or short, and the server issues TURN credentials only when both are set.
- `SIP_TLS_SANS`: every hostname or IP address a volunteer's app will use for the SIP edge.

Open these ports on your firewall:

| Port | Protocol | Used for |
|---|---|---|
| 5061 | TCP | SIP/TLS registration from the apps |
| 3478 (`TURN_PORT`) | UDP | TURN |
| 49160-49200 (`TURN_RELAY_MIN_PORT` to `TURN_RELAY_MAX_PORT`) | UDP | TURN relay range |
| 10000-10199 (`RTP_MIN_PORT` to `RTP_MAX_PORT`) | UDP | Call audio between the app and Asterisk |

Do not put the SIP edge or the app host behind a CDN or proxy. The phone clients verify the TLS chain themselves.

The complete setup, with the certificate options, SIP trunk carrier addresses and the renewal reload, is in the repository's [first-deploy guide](https://github.com/Llamenos-Hotline/llamenos-platform/blob/main/docs/deployment/first-deploy.md#the-sip-leg-does-not-need-a-public-certificate--and-is-not-pinned-to-one). Secrets are listed in the [production checklist](https://github.com/Llamenos-Hotline/llamenos-platform/blob/main/deploy/PRODUCTION_CHECKLIST.md).

## What volunteers turn on

1. In the app, open **Settings** and find **Call Preference**.
2. Choose how you want to be reached:
   - **Phone only**: only your phone rings.
   - **In-app only** (labelled **Browser Only** in the desktop app): the call rings in the app, and your personal phone is not dialled. If the app is not registered, nothing rings for you.
   - **App + Phone** (labelled **Phone + Browser** in the desktop app): the app and your phone ring together, and the first one to answer takes the call.
3. Grant the microphone permission when the app asks.
4. Clock in to a shift. The app registers as soon as you clock in, and the app shows in-app calls as active within about 10 seconds.

Clocking out of your last hub unregisters the app, and the PBX stops ringing it. On the desktop, locking the app also drops the registration. The options that ring the app are unavailable until your admin has set up in-app calling, and the app says so.

During a call you can mute and unmute, and on the desktop you can choose the microphone and speaker. If the audio device is unplugged during a call, the app either recovers or shows an error. It does not go silent without telling you.

The desktop app never stores your SIP password on disk. Quitting the app mid-shift leaves no credential behind.

## Troubleshooting

**The in-app options are greyed out.** The telephony provider is not Asterisk, or `SIP_REGISTRAR_SECRET` is empty, or the SIP edge is not deployed. Calls ring phones in the meantime.

**The app does not ring, but the phone does.** Check that you chose **App + Phone** and that you are clocked in. Check the in-app status in the app: it should say in-app calls are active. If it says in-app audio is unavailable or has failed, the reason is shown.

**The call connects but there is no audio.** This is almost always the firewall. Check that the RTP range (UDP 10000-10199) is open to the Asterisk host, and that `SIP_EXTERNAL_ADDRESS` is an address volunteers can reach. Without it the call sets up and no audio arrives.

**It works on some networks and not others.** A volunteer behind a symmetric NAT or a network that blocks UDP needs the TURN relay. Check that UDP 3478 and the relay range are open, and, on a cloud host behind 1:1 NAT, that `TURN_EXTERNAL_IP` is set.

**The app says in-app access was revoked.** The volunteer is no longer in any hub, or their account was removed. Calls ring their phone if they are still on shift with a phone number.

**Echo or feedback.** Use a headset instead of speakers and move away from hard, reflective surfaces.

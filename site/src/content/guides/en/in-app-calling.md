---
title: "In-App Calling"
description: "Answering hotline calls inside the app instead of on your personal phone, and why this protects your number."
audience: [admin, user]
task: [setup, daily-use]
feature: "in-app-calling"
order: 12
---

In-app calling lets you answer hotline calls without exposing your personal phone number. The call audio goes to the app over the internet, through your organization's own server.

## Why use in-app calling

When calls are routed to your personal phone, that number is part of the telephony connection and your telephony provider can see it. With in-app calling, your phone number is not dialled and is never shown to the caller.

This is especially important for hotlines where volunteer safety is a concern.

## What your admin must set up first

In-app calling works only when your organization runs its own Asterisk phone system with a SIP edge. If your admin has not set this up, the in-app options in your call preferences are unavailable and calls ring your phone. Admins can find the setup steps in [In-app calling](/docs/deploy/providers/in-app-calling).

## Turn it on

1. Open **Settings** in the app and find **Call Preference**.
2. Choose **App + Phone** to ring the app and your phone together. The first one you answer takes the call. This is the safest choice while you are getting started.
3. Or choose **In-app only** to ring only the app. Your personal phone is not dialled. On the desktop app these two options are named **Phone + Browser** and **Browser Only**.
4. Allow the **microphone** when the app asks.
5. Clock in to your shift. The app connects when you clock in and shows that in-app calls are active.

Clocking out of your last hub disconnects the app. On the desktop, locking the app also disconnects it, and no password for the connection is kept on your computer.

## Answering a call

If you belong to more than one hub, a call from any of them rings in the app, and the call shows which hub it is from. Answering a call from a hub you are not viewing does not switch your screen to it until you answer.

During a call you can mute and unmute. On the desktop you can also pick your microphone and speaker. If the audio device is unplugged, the app either recovers or tells you; it never goes silent without a message.

## Which apps support it

- **Desktop app (Linux, macOS, Windows):** in builds that include the voice component. If your build does not, the app says in-app audio is unavailable and calls ring your phone.
- **Android:** supported. The app connects when you clock in.
- **iOS:** supported while the app is open. The phone does not ring from the lock screen yet.

A web browser tab cannot take calls. Only the apps can.

## Tips for call quality

- Use a wired internet connection if possible. Wi-Fi can cause audio dropouts.
- Use a headset to reduce echo and background noise.
- Close bandwidth-heavy applications during your shift.

## Troubleshooting

If you cannot hear the caller or they cannot hear you:

- Check that the app has microphone permission in your device's system settings
- Make sure the correct audio output is selected (for a Bluetooth headset, check that it is connected)
- Try ending and re-answering the call
- If it works on some networks and not others, tell your admin: their firewall may be blocking the audio ports

If the app does not ring, check that you are clocked in and that your call preference includes the app. If the app says in-app access was revoked, you are no longer in any hub. Contact your admin.

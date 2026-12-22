---
title: "Setup: Vonage"
description: Step-by-step guide to configure Vonage as your telephony provider.
nav:
  section: telephony
  order: 3
  label: "Vonage"
  parent: deploy/providers
---

Vonage (formerly Nexmo) offers strong international coverage and competitive pricing. It uses a different API model than Twilio -- Vonage Applications group your number, webhooks, and credentials together.

## Prerequisites

- A [Vonage account](https://dashboard.nexmo.com/sign-up) (free credit available)
- Your Llamenos instance deployed and accessible via a public URL

## 1. Create a Vonage account

Sign up at the [Vonage API Dashboard](https://dashboard.nexmo.com/sign-up). Verify your account and note your **API Key** and **API Secret** from the dashboard home page.

## 2. Buy a phone number

1. Go to **Numbers** > **Buy numbers** in the Vonage Dashboard
2. Select your country and choose a number with **Voice** capability
3. Purchase the number

## 3. Create a Vonage Application

Vonage groups configuration into "Applications":

1. Go to **Applications** > **Create a new application**
2. Enter a name (e.g., "Llamenos Hotline")
3. Under **Voice**, toggle it on and set:
   - **Answer URL**: `https://your-domain.com/api/telephony/incoming` (POST)
   - **Event URL**: `https://your-domain.com/api/telephony/call-status` (POST)
4. Click **Generate new application**
5. Save the **Application ID** shown on the confirmation page
6. Download the **private key** file -- you will need its contents for configuration

## 4. Link the phone number

1. Go to **Numbers** > **Your numbers**
2. Click the gear icon next to your hotline number
3. Under **Voice**, select the Application you created in step 3
4. Click **Save**

## 5. Configure in Llamenos

1. Log in as admin
2. Go to **Settings** > **Telephony Provider**
3. Select **Vonage** from the provider dropdown
4. Enter:
   - **API Key**: from the Vonage Dashboard home page
   - **API Secret**: from the Vonage Dashboard home page
   - **Signature Secret**: from the Vonage Dashboard settings (needed for SMS, see below)
   - **Application ID**: from step 3
   - **Phone Number**: the number you bought (E.164 format)
5. Click **Save**

## Inbound SMS: signed webhooks

Llamenos accepts an inbound SMS or delivery status from Vonage only if it is signed with your account's **signature secret**. The signature secret is not the API secret. Copy it from the settings page of the Vonage API Dashboard and enter it as **Signature Secret** in step 5. Without it, every inbound SMS is refused with `403`.

Which of Vonage's two APIs delivers your messages depends on how the account is set up:

- **Messages API** (webhooks set on the application): Vonage signs each webhook with a token in the `Authorization` header. Keep signed webhooks turned on for the application.
- **SMS API** (webhooks set on the number or the account): ask Vonage support to enable signed webhooks, then in the dashboard settings set the signature method to **SHA-256 HMAC** or **SHA-512 HMAC**, and the webhook HTTP method to **POST-JSON**. The default method, *MD5 hash*, and the MD5 and SHA-1 HMAC methods are refused.

Vonage also signs the time it sends each webhook. Llamenos accepts a webhook for five minutes after that time, with sixty seconds of clock difference allowed either way, and refuses one that is older, is from the future, or carries no time, with `403`. Keep the server's clock synchronized (NTP). If Llamenos could not take a message (for example, no hub admin could read it yet) and Vonage retries it with its original signing time after that window has closed, the retry is refused, so check Vonage's logs for messages you still need.

## 6. Test the setup

Call your hotline number. You should hear the language selection menu. Verify that calls route to on-shift volunteers.

## In-app calling

Calls through Vonage ring volunteers' phones. Volunteers cannot answer them in a browser through Vonage: Llámenos has no Vonage browser calling.

Answering calls inside the app is available only with a self-hosted Asterisk PBX and the SIP edge. See [In-app calling](/docs/deploy/providers/in-app-calling).

## Vonage-specific notes

- **NCCO vs TwiML**: Vonage uses NCCO (Nexmo Call Control Objects) in JSON format instead of XML markup. The Llamenos adapter generates the correct format automatically.
- **Answer URL format**: Vonage expects the answer URL to return JSON (NCCO), not XML. This is handled by the adapter.
- **Event URL**: Vonage sends call events (ringing, answered, completed) to the event URL as JSON POST requests.
- **Private key security**: The private key is stored encrypted. It never leaves the server -- it is only used to generate short-lived JWT tokens.

## Troubleshooting

- **"Application not found"**: Verify the Application ID matches exactly. You can find it under **Applications** in the Vonage Dashboard.
- **No incoming calls**: Make sure the phone number is linked to the correct Application (step 4).
- **Private key errors**: Paste the full PEM content including the `-----BEGIN PRIVATE KEY-----` and `-----END PRIVATE KEY-----` lines.
- **International number formatting**: Vonage requires E.164 format. Include the `+` and country code.

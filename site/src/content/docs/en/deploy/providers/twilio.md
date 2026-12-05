---
title: "Setup: Twilio"
description: Step-by-step guide to configure Twilio as your telephony provider.
nav:
  section: telephony
  order: 1
  label: "Twilio"
  parent: deploy/providers
---

Twilio is the default telephony provider for Llamenos and the easiest to get started with. This guide walks through account creation, phone number setup, and webhook configuration.

## Prerequisites

- A [Twilio account](https://www.twilio.com/try-twilio) (free trial works for testing)
- Your Llamenos instance deployed and accessible via a public URL

## 1. Create a Twilio account

Sign up at [twilio.com/try-twilio](https://www.twilio.com/try-twilio). Verify your email and phone number. Twilio provides trial credit for testing.

## 2. Buy a phone number

1. Go to **Phone Numbers** > **Manage** > **Buy a number** in the Twilio Console
2. Search for a number with **Voice** capability in your desired area code
3. Click **Buy** and confirm

Save this number -- you will enter it in Llamenos admin settings.

## 3. Get your Account SID and Auth Token

1. Go to the [Twilio Console dashboard](https://console.twilio.com)
2. Find your **Account SID** and **Auth Token** on the main page
3. Click the eye icon to reveal the Auth Token

## 4. Configure webhooks

In the Twilio Console, navigate to your phone number's configuration:

1. Go to **Phone Numbers** > **Manage** > **Active Numbers**
2. Click your hotline number
3. Under **Voice Configuration**, set:
   - **A call comes in**: Webhook, `https://your-domain.com/api/telephony/incoming`, HTTP POST
   - **Call status changes**: `https://your-domain.com/api/telephony/call-status`, HTTP POST

Replace `your-domain.com` with your actual Llamenos deployment URL.

## 5. Configure in Llamenos

1. Log in as admin
2. Go to **Settings** > **Telephony Provider**
3. Select **Twilio** from the provider dropdown
4. Enter:
   - **Account SID**: from step 3
   - **Auth Token**: from step 3
   - **Phone Number**: the number you bought (E.164 format, e.g., `+15551234567`)
5. Click **Save**

## 6. Test the setup

Call your hotline number from a phone. You should hear the language selection menu. If you have volunteers on shift, the call will ring through.

## In-app calling

Calls through Twilio ring volunteers' phones. Volunteers cannot answer them in a browser through Twilio: Llámenos has no Twilio browser calling. If the admin settings show WebRTC fields for this provider (an API key, an API secret or a TwiML App SID), leave them blank, because nothing uses them.

Answering calls inside the app is available only with a self-hosted Asterisk PBX and the SIP edge. See [In-app calling](/docs/deploy/providers/in-app-calling).

## Troubleshooting

- **Calls not arriving**: Verify the webhook URL is correct and your server is deployed. Check the Twilio Console error logs.
- **"Invalid webhook" errors**: Make sure the webhook URL uses HTTPS and returns valid TwiML.
- **Trial account limitations**: Trial accounts can only call verified numbers. Upgrade to a paid account for production use.
- **Webhook validation failures**: Ensure the Auth Token in Llamenos matches the one in Twilio Console.

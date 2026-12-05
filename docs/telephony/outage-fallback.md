# Outage fallback: what a caller hears when the app cannot answer

The deployment has one origin on purpose (no CDN, TLS terminated on the host), so
a deploy restart, a database outage or a flood on that origin takes every provider
webhook down with it. A provider that cannot get an answer from `VoiceUrl` plays
its own generic error ("an application error has occurred") and hangs up (#2170).

Every hosted provider can be given a second URL to ask instead. This is the
contract for that URL, what it serves, and what it must never hold.

## What the caller gets

The hub's **unavailable** prompt (`voice.unavailableMessage`), once per enabled IVR
language the provider has a voice for, in the hub's order, then a hang-up. If the
provider speaks none of the hub's languages the default language is spoken; a caller
is never left in silence. There is no forward to a number, no menu, no voicemail and no
callback in the document: any of them would need the origin that is down.

The document is built by `buildOutageDocument` (`apps/worker/telephony/outage-document.ts`)
from the hub's enabled languages and the shipped prompt text, and from nothing else.

| Provider | Field set on the number or application | Document |
|----------|----------------------------------------|----------|
| Twilio | `VoiceFallbackUrl` (`VoiceFallbackMethod=POST`) | TwiML, `answer.xml` |
| SignalWire | `call_fallback_url` | LaML, `answer.xml` |
| Telnyx | TeXML application `voice_fallback_url` | TeXML, `answer.xml` |
| Plivo | application `fallback_answer_url` (`fallback_method=POST`) | Plivo XML, `answer.xml` |
| Bandwidth | `CallInitiatedFallbackUrl` (`...Method=POST`) | BXML, `answer.xml` |
| Vonage | `capabilities.voice.webhooks.fallback_answer_url` (`POST`) | NCCO, `answer.json` |
| Asterisk, FreeSWITCH | none | answered by the PBX's own dialplan; not covered by this page |

Every provider is told to **POST**. The provider sends the caller's number (`From`, `To`)
and call id with the request; a GET would put them in the query string, which a file host
logs, where a POST body is not.

## Configuration

| Variable | Meaning |
|----------|---------|
| `FALLBACK_BASE_URL` | The https origin of the static fallback host. Must not be the webhook host (startup refuses it: a fallback on the host that is down answers nobody). Unset: numbers are provisioned without a fallback, and the server logs that loudly at startup and on every provisioning. |
| `OUTAGE_EXPORT_DIR` | Where the server writes the documents, for the relay that copies them to the fallback host. Unset: nothing is exported (logged at startup). |

The fallback URL registered for a hub is `${FALLBACK_BASE_URL}/outage/<hub id>/answer.xml`
(`answer.json` for Vonage); an instance-wide provider uses `_platform` for the hub id.
It is set when a number is configured (`ProviderSetup.configureWebhooks`); a number
configured before `FALLBACK_BASE_URL` was set has none until it is configured again.

## What the exporter writes

`OutageFallbackService` (`outage-fallback-export` scheduler worker, every 5 minutes and at
start-up) writes `<OUTAGE_EXPORT_DIR>/outage/<hub id>/<document>` for each hub, from the
hub's provider (else the instance-wide one) and enabled IVR languages. A file is rewritten
only when its content changed, through a temp file and a rename, so a relay never copies half
a document; a deleted hub's directory is removed. A language a hub enables reaches the
fallback host within one interval, and the last export keeps answering for as long as an
outage lasts.

## What the fallback host must be

- **Static and secret-free.** The files hold no credential, no phone number, no URL and no
  caller data (a test asserts it). The host needs nothing from the origin to answer.
- **Answers POST** with the file's bytes (all providers POST; Telnyx has a single method for
  both its primary and fallback URL), and GET.
- **Keeps no request bodies**, and no request log it would not be willing to hold on the
  origin: the request carries the caller's number.
- **Is not the origin.** Same host, same outage.

Copying the export directory to that host is the relay's job (deploy tooling, not the app).

## Queued callers

A caller already in the queue is waiting on the origin's `waitUrl`. If the origin goes
down mid-wait, what the provider does with that leg is the provider's: the fallback URL is
asked for a call's first instructions (`VoiceUrl`), not for a queued call's later ones.
Treat queued-caller behaviour as **best effort**: some providers retry the fallback for the
wait callback, some drop the leg. A caller who is dropped calls again and then reaches the
fallback document.

## Not covered here

- A hub's own outage prompt (the default is the unavailable prompt).
- The SIP-bridge PBXs (Asterisk, FreeSWITCH): they have no webhook to fall back from, so
  they need a dialplan fallback on the PBX host itself.

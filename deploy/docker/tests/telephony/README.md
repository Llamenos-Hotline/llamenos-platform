# Telephony end-to-end: a real call through the SIP edge and self-hosted Asterisk

`run-call-e2e.sh` proves that a phone call is routed through the same
client-facing Kamailio edge as a deployment, and that the caller hears the
uploaded prompt — not just that Asterisk booted. It starts, in its own compose
project (`ll-telephony-e2e`), on one Docker network:

| Service       | Role                                                                  |
|---------------|-----------------------------------------------------------------------|
| `app`         | The shipped app image, built from this tree, with the project's own `postgres` and `rustfs` |
| `kamailio`    | Client-facing SIP edge; the only published SIP listener |
| `asterisk`    | The hotline PBX, with the shipped `asterisk-config/` — and no published SIP ports |
| `sip-bridge`  | The shipped bridge image (ARI ↔ app webhooks at `http://app:3000`)   |
| `sip-carrier` | A second Asterisk playing the phone network — TEST ONLY (`carrier/`)  |

…then runs `asterisk-call.e2e.ts` against the app's published port:

Every scenario provisions the SIP trunk the way an operator does, through
`POST /api/provider-setup/create-sip-trunk`, which writes it into the PBX over
ARI (astdb, on the `asterisk-db` volume). The simulated caller sends SIP
traffic to Kamailio, which dispatches it to Asterisk; no E2E client can connect
directly to a host-published Asterisk SIP port.

Because Kamailio relays the call, Asterisk sees it from Kamailio's address and
never from the carrier's — so the PBX cannot tell the carrier from anyone else by
source address, and nothing in it tries to. **The edge authenticates the
carrier**: Kamailio accepts an initial request on UDP/TCP 5060 only from the PBX
or from an address the app lists as the carrier's (it pulls the list from
`GET /internal/sip-edge/carrier-sources`, here the simulated carrier,
`docker-compose.carrier.yml`), refuses everything else with `403` before it is
relayed, strips any `X-Llamenos-Trunk` header a request arrives with, and stamps
`X-Llamenos-Trunk: <trunk id>.<SIP_TRUNK_HEADER_SECRET>` on a request from a
carrier address. Asterisk identifies relayed carrier traffic as the trunk by that
header (`endpoint_identifier_order = username,header`), never by address. The
trunk endpoint is identifiable by that header and nothing else
(`identify_by = header`), so a From user of `trunk` selects nothing (#3249).
The header is believable because of its VALUE, not because the PBX is out of
reach: the secret half is held only by the edge and the trunk's `identify`, so a
sender that reaches Asterisk directly (another container on its network) cannot
be identified as the trunk (#3579). Where addresses are pinned (Ansible) a pjsip
ACL also refuses SIP from every internal address but the edge's. The trunk is
provisioned with `inboundMatch: [<the carrier's own address>]` — the one call that
writes both the PBX's `identify` and the edge's allowlist (#3240) — and **never**
with the edge in it: that would make everything the edge relays, which is
everything that can reach its published port, the carrier. The registration trunk
is identified the same way (it sets no `line` parameter, which would be a second
way in), so its calls must arrive from an address in the edge's allowlist too.

1. **Answered call** — provisions a hub, the Asterisk provider, a volunteer and
   the trunk through the API; the carrier dials the hotline over SIP; the worker's IVR and
   queue run over the bridge; the bridge rings the volunteer's number through
   the trunk; the carrier's "phone" answers; the worker accepts the answer and
   the bridge puts both legs in an ARI mixing bridge. Asserts the call is
   `in-progress` and answered by the volunteer, the PBX bridge holds exactly the
   two legs, the call ends `completed` when the volunteer hangs up (and the
   caller is released), the audit log has `callAnswered`/`callEnded`, and, for a
   hub that opted in to recording, the app serves a real WAV recording of the
   call (the worker copies it off the PBX into its own store and deletes the
   PBX's copy, #2309).
2. **Caller hangs up while ringing** — the volunteer's phone never answers; the
   caller hangs up; asserts the call ends `unanswered` with `callMissed`, and no
   volunteer leg is left ringing on either PBX.
3. **No trunk, then a trunk** — with the trunk removed, the carrier's call is
   refused by the PBX and never reaches the worker; once the operator
   provisions the trunk, the carrier's next call is answered.
4. **Restart persistence** — provisions the trunk, restarts the Asterisk
   container, waits for the bridge to reconnect, and routes a call through the
   trunk written before the restart. (Fails if the trunk store is `memory`.)
5. **Registration trunk** — provisions with the username/password the carrier
   issued (`carrier/pjsip.conf`); asserts the carrier holds the hotline's
   registration, then routes a call in through the edge (identified by the header,
   like any carrier's) and out to the volunteer with digest authentication.
6. **The caller hears the uploaded prompt** — the hub rate-limits to one call a
   minute; the caller's second call is turned away and, with no prompt
   uploaded, hears the generated rate-limit message. The operator's WebM upload
   is refused; a 2 s 1 kHz PCM WAV is accepted. The third call is turned away
   again, and the carrier's recording of what the caller heard (`[caller-hears]`
   in `carrier/extensions.conf`) holds the tone for its whole length, and not
   the generated message: the upload wins. Fails without the media cache
   directory (`asterisk-entrypoint.sh`) or with an immediate hangup.
7. **Uploaded greeting, then hold message** — both uploads are heard, in order,
   before the caller is queued.
8. **Generated menu and prompts (#1347)** — a hub offering Spanish and French,
   with nothing uploaded; a caller from a French number presses nothing. The
   recording holds, in order, the Spanish and French menu options, then the
   French greeting and hold message — each found by normalised cross-correlation
   (`audio-match.ts`) with the exact clip the app serves for it
   (`fetch-speech.ts`, which mints the same signed URL the worker hands the PBX).
9. **Unspeakable language (#679)** — the same, from a Philippine number:
   Tagalog has no offline voice, so the call is not assigned it and proceeds in
   the hub's first speakable language: the caller hears the Spanish greeting and
   hold message.

10. **A stranger is not the carrier** — an INVITE on UDP 5060 from this host (neither
   the PBX nor a carrier address), plain and with a forged `X-Llamenos-Trunk`
   header, gets `403` from the edge; the PBX's own SIP trace never shows it and it
   becomes no channel.
11. **A stranger cannot make the edge relay a request for a dialog it never recorded
   (#3239)** — an INVITE carrying a forged To tag and a Route naming the edge, whose
   request-URI is the PBX, gets `403` from the edge, and the PBX's own SIP trace
   never shows it. The edge relays a request inside a dialog to the request-URI its
   *sender* chose, so it relays one only for a dialog it recorded itself (the
   dialog module, every INVITE it relays in either direction); the PBX is the one
   source believed without that. `kamailio-edge.e2e.ts` has the same refusal over
   verified TLS, from an authenticated client.
12. **An answered call is ended from either end through the edge** — the caller's
   leg is the dialog that runs through the edge: the carrier hangs it up and the
   PBX's channel ends; on a second call the PBX hangs it up and the carrier's
   channel ends, so the PBX's BYE reached the carrier. This is what a source-address
   check on the second pass of that BYE broke, and what a stricter dialog check
   would break. (The re-INVITE halves are in `kamailio-edge.e2e.ts`, whose client
   leg the spec drives from both ends.)
13. **A client's trunk header does not survive the edge** — an INVITE over verified
   TLS 5061 carrying `X-Llamenos-Trunk: trunk` (both spellings) from a From user no
   endpoint is named after reaches the PBX *without* the header and is refused as
   unidentified (401), becoming no channel. This covers the header path only: a
   From user of `trunk` still reaches the trunk endpoint by username
   identification (#3249, open).

`audio-match.test.ts` proves the instrument itself: it finds a clip that was
played through µ-law and rejects one that was not.

## The per-volunteer SIP registrar

`run-register-e2e.sh` proves the safe half of #1435 against the same stack
(own compose project `ll-telephony-register-e2e`). It runs four specs: the edge
(`kamailio-edge.e2e.ts`), the registrar (`asterisk-register.e2e.ts`), the logs
(`kamailio-logs.e2e.ts`) and the restart measurement
(`kamailio-restart.e2e.ts`, last, because it restarts the PBX).

`kamailio-edge.e2e.ts` (#1688) asserts the SIP edge is **actually up** —
measured at the socket, never in file text: the Kamailio container is running
with zero restarts and answers `kamcmd core.version`; a SIP OPTIONS over UDP
TLS 5061 gets a 200 from Kamailio itself (verified against the published trust
anchor), and UDP/TCP 5060 — where this host is neither the PBX nor a carrier —
gets Kamailio's own `403`; and a REGISTER through the TLS listener
with an ARI-provisioned credential gets 200 while a wrong secret gets 401.
It replaces a test that asserted the compose file *contained certain strings*
— an assertion a dead edge satisfies, which is how the edge spent its life
down while everything looked configured.

The same spec asserts the edge **routes a call** (#3013), against a real
Asterisk: a client registers through the TLS listener, the PBX dials it, and
the spec measures what the client receives and what the PBX receives back.
The INVITE reaches the client over the connection it registered on (the edge
puts itself on the REGISTER's `Path`, Asterisk's AOR has `support_path`, and
the edge relays a PBX request that carries that Path instead of dispatching it
back to the PBX); its `Record-Route` names the address clients dial —
`SIP_EDGE_ADVERTISE`, which the runner sets to the published port — and never
`0.0.0.0`; the PBX's ACK reaches the client, and the client's own BYE, addressed
by that route set, ends the call on the PBX. A second case drops the call while
it rings and expects the CANCEL at the client. A third answers the call and
changes and ends it from BOTH ends (#3239): the PBX holds it (a re-INVITE the
client receives and acknowledges), the client re-INVITEs (the PBX answers 200),
and the PBX hangs it up (a BYE the client receives). The edge relays a request
inside a dialog only if it recorded the dialog, so this is what proves the check
lets real traffic through; a fourth has an authenticated client send a BYE for a
dialog that does not exist, to an address of its choosing, and expects `403`. The
test client (`sip-ua.ts`)
answers with every `Via` it was sent, as a real client must: a response naming
only the PBX's is dropped by the edge.

### The edge's policy: TLS-only registration, volatile state, DTLS-SRTP-only media (#3147)

`kamailio-edge.e2e.ts` also measures what the voice edge refuses and what it
keeps — each case was written to fail against the previous config first:

* **A client registers on verified TLS 5061 and nowhere else.** A `REGISTER`
  over plaintext UDP or TCP 5060 is `403` from every source the listener serves:
  a stranger (this host), the simulated carrier's address and the PBX's own. Before
  V-A the last two were stamped/relayed to the registrar, which challenged them. A
  control proves the same listener still answers OPTIONS from the PBX and the
  carrier, and `asterisk-call.e2e.ts` (`run-call-e2e.sh`) proves trunk ingress,
  recorded-dialog routing, CANCEL and teardown. 5060 stays published because the
  carrier dials it and the PBX dials the edge on it; nothing else uses it.
* **Registration is volatile.** After a client registers, the PBX holds its
  contact (`pjsip list contacts`), and the PBX's persistent store (astdb: the
  endpoint, aor and auth objects, which are what let a client re-register with
  no re-provisioning) holds no contact, nor the Path that carries the client's
  address. The edge has no location table (`kamcmd ul.dump` is unknown).
* **Media is DTLS-SRTP over `UDP/TLS/RTP/SAVP`, or nothing.** Through the edge,
  against a volunteer endpoint provisioned with the registrar's own
  `VOLUNTEER_MEDIA_POLICY` (imported from `registrar.ts`, not copied): an INVITE
  offering plain `RTP/AVP` is `488` with no SDP and no channel; an SDES
  `RTP/SAVP` offer (`a=crypto`) is `488` likewise; only a DTLS-SRTP offer in
  `UDP/TLS/RTP/SAVP` with a fingerprint, the profile the shipped Android and
  desktop clients offer, is answered `200`, with the PBX's own fingerprint, the
  same profile and no `a=crypto`. The endpoint sets **no** `use_avpf`:
  `use_avpf: yes` makes Asterisk accept only `UDP/TLS/RTP/SAVPF` and `488` the
  SAVP offer, which would take every volunteer's calls down while no client
  offers SAVPF. So a DTLS offer in `UDP/TLS/RTP/SAVPF` is `488` today, and a test
  says so; the change that makes the last client offer SAVPF flips `use_avpf` and
  both of those tests together. `E2E_MUTATE_AVPF=yes` provisions the endpoint with
  `use_avpf: yes`, and the SAVP test fails. `E2E_MUTATE_MEDIA_ENCRYPTION=no|sdes`
  provisions the test endpoint with a weaker policy, to show the refusals can fail
  (`no`: the plain offer is answered; `sdes`: the SDES offer is). The target
  extension is `e2eecho`, mounted by `docker-compose.edge-e2e.yml`.

`kamailio-logs.e2e.ts` reads the edge's and coturn's logs after the traffic
that used to write a source address (refusals, malformed input, failed and
aborted TLS handshakes, registrations) and finds none: Kamailio's by the
addresses clients and strangers are seen from (the networks' gateways and the
carrier), coturn's — it is on the host network — by a UDP source port the spec
owns. coturn runs here on its own loopback port (`E2E_TURN_PORT`).

`kamailio-restart.e2e.ts` restarts the PBX under `E2E_RESTART_CLIENTS`
(default 100) registered clients and measures the worst-case burst back: every
contact is gone and every endpoint kept, then every client re-registers at once,
retrying while the PBX is down. The `RESTART-BURST` JSON line it prints (and
`E2E_MEASUREMENTS_FILE`, when set) is what the spec records.

With `E2E_RESTART_WINDOW_SECONDS=600` (the registrar's cap; any other value fails
the test) it also lives out the real registration window, which takes about 11
minutes: the clients register asking for 3600 s, the PBX restarts, and each client
refreshes once at a uniformly random point of the 600 s window after it (what a
client's own timer does after a restart at an arbitrary moment), while the PBX's
contact count is sampled every 30 s. Three control clients register after the
restart asking for 3600 s and never refresh; they must be gone from the PBX within 90 s after
the cap (Asterisk removes a contact in a sweep after its expiry, not at it), and the time each goes is recorded. It prints
`RESTART-WINDOW` (and writes `$E2E_MEASUREMENTS_FILE.window.json`). Unset, the
test is skipped.

`asterisk-register.e2e.ts`: `/api/telephony/sip-token`
issues a REAL per-volunteer identity — username `vol_<pubkey16>`, a derived
per-endpoint secret, time-limited TURN credentials — and that identity
registers through the client-facing SIP edge against the live PBX:

1. The operator configures the Asterisk provider through the API
   (`sipDomain` is the public registrar host clients REGISTER against).
2. A volunteer fetches `/api/telephony/sip-token`; the worker provisions
   `auth`/`aor`/`endpoint` on the PBX over ARI (the #1327 trunk path) and
   returns the credential plus RFC 8489 TURN credentials.
3. `sip-register.ts` — a minimal SIP REGISTER client — validates Kamailio's
   published trust anchor, answers the digest challenge over TLS, and registers
   through the edge: 200 OK with the issued credential, 401 with a wrong one,
   401 again after the volunteer's account is deleted (the revocation hook
   removes the PJSIP objects; the e2e checks they are gone over ARI).

The app-facing TLS listener (`:5061`) belongs to Kamailio. The PBX TLS
transport remains internal for PBX-side integration; this e2e verifies the
client-facing TLS handshake and registration rather than a direct PBX socket.

```sh
deploy/docker/tests/telephony/run-register-e2e.sh                       # needs only Docker and bun
deploy/docker/tests/telephony/run-register-e2e.sh --keep                # leave the stack up
```

## The Android transport and media layer (#1188)

`run-android-sip-e2e.sh` drives the **production `LinphoneService` on an
emulator** against this same PBX, over **TLS**, and reads the evidence off
Asterisk's own log. It exists because all three defects it covers are invisible
to a unit test: each is decided where liblinphone meets Asterisk, and each
produced a client that believed it was configured correctly.

| Defect | What was wrong | Evidence it is fixed |
|---|---|---|
| TLS trust | The client set no root CA, the edge certificate is self-signed → `tlsv1 alert unknown ca`. | A `200 OK` for a `REGISTER` through Kamailio's TLS listener, with `verifyServerCertificates`/`verifyServerCn` still on; Asterisk receives the forwarded request over its internal UDP transport. |
| SRTP vs DTLS | The client mandated `SRTP`; the endpoint is provisioned `media_encryption: dtls`. Nothing could negotiate. | Asterisk's SDP answer (`UDP/TLS/RTP/SAVP`, `a=fingerprint`) and `StreamsRunning` with `currentParams.mediaEncryption == DTLS`. |
| ICE dropped | `iceServers` was deserialised and discarded — no STUN, no TURN, no `natPolicy`. | `a=candidate` lines of types beyond `host` in the offer Asterisk logs. |

It also grants the app the runtime `RECORD_AUDIO` permission it now asks a
volunteer for at clock-in — without which a perfectly negotiated call has no
microphone.

How the pieces fit:

* The emulator reaches the host, and only the host, at `10.0.2.2`. So that is
  the configured `sipDomain`, the `TURN_HOST`, **and** a mandatory
  `subjectAltName` on the Kamailio edge certificate — a client verifies the
  hostname as well as the chain.
* The trust anchor is not installed out of band. `/api/telephony/sip-token`
  publishes the SIP edge's certificate (public half only) in its response, and
  that response arrives over the app's own certificate-pinned HTTPS channel.
  The client makes it the *only* root CA for SIP.
* CoTURN runs on **host networking**, because a TURN server on a bridge network
  advertises its container address in the relay candidate — allocation succeeds
  and the candidate is useless, which is exactly the case a symmetric-NAT
  volunteer depends on.
* `extensions.d/e2e-volunteer-echo.conf` is bind-mounted over `/etc/asterisk/extensions.d/`
  and adds one answer-and-echo target to the volunteer dialplan context. The
  PBX answering is the only way to read the AGREED encryption and a nominated
  ICE pair off the PBX rather than off the client, and the echo returns the
  volunteer's own audio so RTP is proven in both directions. Nothing ships in
  `extensions.d/`; a deployment's dialplan is unchanged.

**The INVITE is placed by the test**, through a `coreForTesting()` seam. The
product has no outbound-calling feature, and the inbound INVITE path — the
server dialling a registered volunteer — does not exist yet (#1188). So this
proves the whole layer *beneath* that keystone, on the volunteer↔PBX leg, and
claims nothing about a caller reaching a volunteer.

```sh
deploy/docker/tests/telephony/run-android-sip-e2e.sh                 # boots everything, incl. an emulator
deploy/docker/tests/telephony/run-android-sip-e2e.sh --no-emulator   # use the device already on adb
deploy/docker/tests/telephony/run-android-sip-e2e.sh --keep          # leave the stack and emulator up
```

Logs and the issued credential land in `.android-sip-evidence/` (gitignored).

```sh
deploy/docker/tests/telephony/run-call-e2e.sh                         # needs only Docker and bun
deploy/docker/tests/telephony/run-call-e2e.sh --keep -g 'hears the prompt'   # one scenario; leave the stack up
E2E_ARI_DEBUG=1 deploy/docker/tests/telephony/run-call-e2e.sh --keep   # log every ARI event
```

The first run builds the app image (including the Rust crypto library), which
takes several minutes; later runs reuse Docker's cache.

## What it does not cover

- **FreeSWITCH, in this suite.** Its adapter plays the same generated-speech URLs through
  mod_httapi, but no FreeSWITCH runs in the call suite. One does run in the caller-identity
  harness below, which covers a single claim and not the call flow.
- **Intelligibility.** A clip found in the recording is the clip the app
  synthesised; whether a listener understands it is measured separately
  (#1347: ASR over the G.711 channel), not here.
- **Whether the hold music is pleasant.** The track is synthesised into the
  image (`Dockerfile.asterisk`, stage `pbx-audio`); the suite proves the caller
  hears it — again after each wait message, which ends it — and hears the
  voicemail beep (#1316), not how either sounds.
- **DTMF input.** The captcha and multi-digit menu paths are covered by the
  bridge's unit tests, not driven over SIP here.
- **The voicemail recording itself.** The caller is driven into voicemail and
  hears its prompt and beep; the recording the bridge fetches afterwards is
  covered by unit tests only.
- **A real carrier or NAT.** Both PBXs share one Docker network.

## Why the app runs in the stack

Asterisk fetches operator-uploaded prompts from the URL the app hands it,
which is the origin the bridge's webhooks reach (`http://app:3000`). From a
container, a worker on the host is only reachable if the host firewall lets
container traffic in — ufw drops it by default — so a host-run worker can never
serve a prompt to the PBX. Running the shipped image on the compose network is
also what production does, so the app reaches ARI as `http://asterisk:8088`
and the bridge as `http://sip-bridge:3000` without any name mapping.

## Name resolution (#1690)

`run-asterisk-name-resolution.sh` builds `deploy/docker/Dockerfile.asterisk` and
checks, against a live PBX, that a SIP target given by name resolves — including a
name only `/etc/hosts` knows, which the unmodified upstream image cannot resolve
(`0 viable targets`) — while Docker-DNS names still resolve and a name nothing
resolves still fails. It runs the unmodified image alongside as a control and
fails if the control stops showing the defect. Needs Docker only.

## The caller's number never reaches a volunteer leg (#3694)

Two small harnesses, one per self-hosted PBX, each starting **one PBX with its identity
options left at their defaults** and a Bun container that drives the real bridge code
(`CommandHandler` over a real `EslClient` / `AriClient`) against it. A caller dials the hotline;
the bridge rings the volunteer; the volunteer's phone — a Yealink-style UA that allows `UPDATE`
— records every SIP datagram it is sent, which is what the volunteer's carrier and handset
would see.

| Script | PBX | What it asserts |
|--------|-----|-----------------|
| `run-freeswitch-wire.sh` | FreeSWITCH 1.11.3 (digest-pinned) | the bridge's leg gets the hotline number and, after the `ACK`, nothing carrying the caller's number — not when a display update naming the caller is requested for the leg, which a leg **without** `ignore_display_updates` is sent as `UPDATE` + `P-Asserted-Identity` (the control) |
| `run-asterisk-wire.sh` | Asterisk, the image `Dockerfile.asterisk` builds on | the bridge's leg gets the hotline number and, after the `ACK`, nothing but the `BYE` that ends it; an endpoint that asserts identity (`send_pai`) is sent a re-INVITE naming the caller when the caller is set as its connected line (the control) |

Each ends with a marker that must arrive after anything the PBX would have sent (a DTMF `INFO` on
FreeSWITCH, the leg's `BYE` on Asterisk), so an absence is a proof and not a race. Each fails if
its control does not see the leak, so neither can pass because it cannot see. Both use only
`555-01xx` numbers and no deployed host; `pbx-wire-config.test.ts` (unit tier) keeps their PBX
configuration at the defaults.

### The volunteer who answers is joined to the caller (#3707)

Both scripts then run `volunteer-leg.wire.ts` against the same PBX, with phones that ring until
told to pick up. It asserts that two volunteers ring at once, that the one who answers is bridged
to the waiting caller while the other stops ringing, and that the worker hears of one incoming
call (the caller's) and one answer. It also picks up a leg the bridge originated **without** its
app args, and asserts the leg is hung up and the worker is told nothing.

The bridge names every leg it originates (`llamenos-leg-…`, ARI `channelId` / FreeSWITCH
`origination_uuid`), and a channel with such a name is never treated as an incoming call. The ESL
unit tests replay event bodies recorded from the FreeSWITCH above
(`sip-bridge/src/clients/fixtures/esl/`).

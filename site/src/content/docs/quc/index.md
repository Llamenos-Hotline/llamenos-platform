---
title: Rutz'ib'axik
description: Taweta'maj jawi' tik'otob', tawokisaj, ch'ab'ej ri Llamenos.
---

## Ruk'utunsaxik ri uchakul ri runik'oj

Ri Llamenos jun runik'oj ichinan jun wuj (SPA) ri tikowin tik'otob' pa **Cloudflare Workers** o pa ranik'oj ruk' **Docker Compose / Kubernetes**. Kuk'ay ri uxojik siponik, SMS, WhatsApp, chuqa' Signal — konojel e ko' k'ayew chike ri ajpatanib' ruk' jun k'utb'al chik.

| Componente | Cloudflare | Tikojo Tik'otob' |
|---|---|---|
| Nuk'samaj chib'äl | Vite + React + TanStack Router | Junam |
| Ajk'ayb'al | Cloudflare Workers + 6 Durable Objects | Node.js + PostgreSQL |
| Yakb'al taq wuj | R2 | RustFS (S3-compatible) |
| Ch'ab'äl | Twilio, SignalWire, Vonage, Plivo, o Asterisk | Junam |
| Tzijob'exik | SMS, WhatsApp Business, Signal | Junam |
| Ri ch'ob'onik | WebSocket keypairs (BIP-340 Schnorr) + WebAuthn | Junam |
| Etz'apwach | ECIES (secp256k1 + XChaCha20-Poly1305) | Junam |
| Tzijtz'ib'axik | Pa rokiyonel nuk'samaj chib'äl Whisper (WASM) | Pa rokiyonel nuk'samaj chib'äl Whisper (WASM) |
| i18n | i18next (13 ch'ab'äl) | Junam |

## Taq Patanijel

| Patanijel | Rikowin ruk'utik | Rikowin rub'anik |
|---|---|---|
| **Ajoyon** | Maj (teléfono/SMS/WhatsApp/Signal) | Tisipon pe o tak' b'aq tzijob'al pa ri ruch'awib'al |
| **Ajpatan** | Ruk' ri tz'ib'axik, taq ch'awib'al e ya'on | Tak'ul siponik, tatz'ib'aj taq ch'ab'äl, tatak b'aq tzijob'al |
| **Ajal Q'axeb'al Tzij** | Ruk' ri q'axeb'al tzij xwi | Takom b'anik q'axeb'al tzij etz'apwach ruk' taq wuj |
| **K'amalb'e** | Konojel taq tz'ib'axik, q'axeb'al taq tzij, ch'awib'al, etal raqan | Tak'axaj ajpatanib', ch'akul taq ri', b'eyab', q'atej taq ruxak, runik'oj |

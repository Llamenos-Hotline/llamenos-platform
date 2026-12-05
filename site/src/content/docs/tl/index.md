---
title: Dokumentasyon
description: Alamin kung paano mag-deploy, mag-configure, at gamitin ang Llamenos.
---

## Pangkalahatang-tanaw ng arkitektura

Ang Llamenos ay isang single-page application (SPA) na sinusuportahan ng Cloudflare Workers at Durable Objects. Walang tradisyonal na mga server na kailangang pamahalaan.

| Bahagi | Teknolohiya |
|---|---|
| Frontend | Vite + React + TanStack Router |
| Backend | Cloudflare Workers + Durable Objects |
| Telephony | Twilio, SignalWire, Vonage, Plivo, o Asterisk (sa pamamagitan ng TelephonyAdapter interface) |
| Auth | WebSocket keypairs (BIP-340 Schnorr) + WebAuthn |
| Encryption | ECIES (secp256k1 + XChaCha20-Poly1305) |
| Transcription | Client-side Whisper (WASM) |
| i18n | i18next (12+ na wika) |

## Mga Tungkulin

| Tungkulin | Makikita | Magagawa |
|---|---|---|
| **Tumatawag** | Wala (GSM phone) | Tumawag sa numero ng hotline |
| **Boluntaryo** | Sariling mga nota lamang | Sagutin ang mga tawag, sumulat ng mga nota sa panahon ng shift |
| **Admin** | Lahat ng nota, audit log, datos ng tawag | Pamahalaan ang mga boluntaryo, shift, ban, mga setting |

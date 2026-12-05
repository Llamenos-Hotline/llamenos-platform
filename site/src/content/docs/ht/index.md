---
title: Dokimantasyon
description: Aprann kijan pou deplwaye, konfigire, epi itilize Llamenos.
---

## Apèsi sou achitekti a

Llamenos se yon single-page application (SPA) ki fonksyone ak Cloudflare Workers ak Durable Objects. Pa gen okenn sèvè tradisyonèl pou jere.

| Konpozan | Teknoloji |
|---|---|
| Frontend | Vite + React + TanStack Router |
| Backend | Cloudflare Workers + Durable Objects |
| Telefoni | Twilio, SignalWire, Vonage, Plivo, oswa Asterisk (atravè TelephonyAdapter interface) |
| Otantifikasyon | WebSocket keypairs (BIP-340 Schnorr) + WebAuthn |
| Chifraj | ECIES (secp256k1 + XChaCha20-Poly1305) |
| Transkripsyon | Whisper nan kote kliyan (WASM) |
| i18n | i18next (12+ lang) |

## Wòl yo

| Wòl | Ka wè | Ka fè |
|---|---|---|
| **Moun k ap rele** | Anyen (telefòn GSM) | Rele nimewo liy dirèk la |
| **Volontè** | Pwòp nòt pa li sèlman | Reponn apèl, ekri nòt pandan ekip travay |
| **Administratè** | Tout nòt, jounal odit, done apèl | Jere volontè, ekip travay, entèdiksyon, paramèt |

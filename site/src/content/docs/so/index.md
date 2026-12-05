---
title: Dukumeentiyada
description: Bar sida loo daajiyo, loo habeeyo, oo loo isticmaalo Llamenos.
---

## Soo-koobid qaab-dhismeedka

Llamenos waa single-page application (SPA) oo ku shaqan karta **Cloudflare Workers** ama infrastrukturadaadaaga iyadoo loo marayo **Docker Compose / Kubernetes**. Waxay taageertaa wicitaannada codka, SMS, WhatsApp, iyo Signal — oo dhan loo wada xiriira ku-simaha shift-ka iyadoo loo marayo interface isku mid ah.

| Qayb | Cloudflare | Iskaashi-hoosaad |
|---|---|---|
| Frontend | Vite + React + TanStack Router | Isku mid |
| Backend | Cloudflare Workers + 6 Durable Objects | Node.js + PostgreSQL |
| Blob Storage | R2 | RustFS (S3-compatible) |
| Codka | Twilio, SignalWire, Vonage, Plivo, ama Asterisk | Isku mid |
| Farriimaha | SMS, WhatsApp Business, Signal | Isku mid |
| Auth | WebSocket keypairs (BIP-340 Schnorr) + WebAuthn | Isku mid |
| Encryption | ECIES (secp256k1 + XChaCha20-Poly1305) | Isku mid |
| Transcription | Client-side Whisper (WASM) | Client-side Whisper (WASM) |
| i18n | i18next (13 luuqadood) | Isku mid |

## Doorarka

| Door | Arki karaa | Sameyn karaa |
|---|---|---|
| **Wicitaanka** | Waxba (telefoonka/SMS/WhatsApp/Signal) | Wiciso ama fariin u dir xotiyaha |
| **Ku-sime** | Qoraalladaada, wada-hadallada la kugu xilsaartay | Jawaab wicitaanno, qor qoraallo, jawaab farriimaha |
| **Wariye** | Warbixinnadaada keliya | Gudbi warbixin encrypt ah oo leh lifaaqyada faylasha |
| **Maamul** | Dhammaan qoraallada, warbixinnada, wada-hadallada, log-yada baaritaanka | Maamul ku-simaha, shift-yada, kanaallada, mamnuucyada, goobaha |

---
title: Belgekirin
description: Fêr bibe ka meriv çawa Llamenos saz dike, mîheng dike û bi kar tîne.
---

## Kurteya mîmarîyê

Llamenos sepaneke rûpelê yekane (SPA) ye ku dikare li ser **Cloudflare Workers** an jî li ser înfrastruktura xwe bi riya **Docker Compose / Kubernetes** bixebite. Ew bangên dengî, SMS, WhatsApp, û Signal-ê piştgirî dike — hemû ji bo xwebexşên li ser nobetê bi rêya navgîniyek yekbûyî têne rêvebirin.

| Parçe | Cloudflare | Xweser-Hostkirî |
|---|---|---|
| Frontend | Vite + React + TanStack Router | Heman |
| Backend | Cloudflare Workers + 6 Durable Objects | Node.js + PostgreSQL |
| Depoya Blob | R2 | RustFS (S3-hevbeş) |
| Deng | Twilio, SignalWire, Vonage, Plivo, an Asterisk | Heman |
| Peyam | SMS, WhatsApp Business, Signal | Heman |
| Rastdanîn | WebSocket keypairs (BIP-340 Schnorr) + WebAuthn | Heman |
| Şîfrekirin | ECIES (secp256k1 + XChaCha20-Poly1305) | Heman |
| Transkrîpsiyon | Client-side Whisper (WASM) | Client-side Whisper (WASM) |
| i18n | i18next (13 ziman) | Heman |

## Rol

| Rol | Dikare bibîne | Dikare bike |
|---|---|---|
| **Bangker** | Tiştek (telefon/SMS/WhatsApp/Signal) | Bang bike an peyamê bişîne xeta germ |
| **Xwebexş** | Notên xwe, axaftinên hatine tayînkirin | Bersiva bangên bide, not binivîse, bersiva peyaman bide |
| **Raporger** | Tenê raporên xwe | Raporên şîfrekirî bi pelên pêvekê bişîne |
| **Rêveber** | Hemû not, rapor, axaftin, tomarên kontrolê | Xwebexş, nobet, kanal, qedexe, mîheng birêve bibe |

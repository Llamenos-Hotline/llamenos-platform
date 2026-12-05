---
title: Tu'un Yaa
description: Kavi ke kunkaa va'a, ke konfigurar, ni ke kuu Llámenos.
---

## Saa ka'vi kuña'a arquitectura

Llámenos iin aplicación de página única (SPA) ke ku'ni funcionar nu **Cloudflare Workers** a nu servidor nuu **Docker Compose / Kubernetes**. Soporta llamadas voz, SMS, WhatsApp, ni Signal — todo enrutado a voluntarios de turno nuu iin interfaz unificada.

| Componente | Cloudflare | Autoalojado |
|---|---|---|
| Frontend | Vite + React + TanStack Router | Saa |
| Backend | Cloudflare Workers + 6 Durable Objects | Node.js + PostgreSQL |
| Almacenamiento | R2 | RustFS (compatible S3) |
| Voz | Twilio, SignalWire, Vonage, Plivo, a Asterisk | Saa |
| Mensajería | SMS, WhatsApp Business, Signal | Saa |
| Autenticación | WebSocket keypairs (Schnorr BIP-340) + WebAuthn | Saa |
| Cifrado | ECIES (secp256k1 + XChaCha20-Poly1305) | Saa |
| Transcripción | Whisper lado cliente (WASM) | Whisper lado cliente (WASM) |
| i18n | i18next (13 idiomas) | Saa |

## Roles

| Rol | Ka'vi | Ka'ni |
|---|---|---|
| **Llamante** | Ndee'i (teléfono/SMS/WhatsApp/Signal) | Llamar a enviar mensaje a línea caliente |
| **Voluntario** | Notas propias, conversaciones asignadas | Ke skaka llamadas, ke taji notas, ke respondi mensajes |
| **Reportero** | Ña'a reportes propios | Ke enviar reportes cifrados nuu archivos adjuntos |
| **Ña'a** | Todas notas, reportes, conversaciones, logs auditoría | Ke kunche'e voluntarios, turnos, canales, bloqueos, configuración |

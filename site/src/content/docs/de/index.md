---
title: Dokumentation
description: Erfahren Sie, wie Sie Llamenos bereitstellen, konfigurieren und verwenden.
---

## Architekturuebersicht

Llamenos ist eine Single-Page-Anwendung (SPA), die auf **Cloudflare Workers** oder auf Ihrer eigenen Infrastruktur ueber **Docker Compose / Kubernetes** laufen kann. Sie unterstuetzt Sprachanrufe, SMS, WhatsApp und Signal -- alles an diensthabende Freiwillige ueber eine einheitliche Oberflaeche geroutet.

| Komponente | Cloudflare | Selbst gehostet |
|---|---|---|
| Frontend | Vite + React + TanStack Router | Gleich |
| Backend | Cloudflare Workers + 6 Durable Objects | Node.js + PostgreSQL |
| Speicher | R2 | RustFS (S3-kompatibel) |
| Sprache | Twilio, SignalWire, Vonage, Plivo oder Asterisk | Gleich |
| Nachrichten | SMS, WhatsApp Business, Signal | Gleich |
| Authentifizierung | WebSocket-Schluessel (BIP-340 Schnorr) + WebAuthn | Gleich |
| Verschluesselung | ECIES (secp256k1 + XChaCha20-Poly1305) | Gleich |
| Transkription | Client-seitiges Whisper (WASM) | Client-seitiges Whisper (WASM) |
| i18n | i18next (13 Sprachen) | Gleich |

## Rollen

| Rolle | Kann sehen | Kann tun |
|---|---|---|
| **Anrufer** | Nichts (Telefon/SMS/WhatsApp/Signal) | Die Hotline anrufen oder Nachrichten senden |
| **Freiwilliger** | Eigene Notizen, zugewiesene Konversationen | Anrufe entgegennehmen, Notizen schreiben, Nachrichten beantworten |
| **Berichterstatter** | Nur eigene Berichte | Verschluesselte Berichte mit Anhaengen einreichen |
| **Administrator** | Alle Notizen, Berichte, Konversationen, Auditprotokolle | Freiwillige, Schichten, Kanaele, Sperren und Einstellungen verwalten |

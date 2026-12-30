---
title: Documentation
description: Learn how to deploy, configure, and use Llamenos.
nav:
  section: setup
  order: 1
  label: "Overview"
---

## Architecture overview

Llamenos is self-hosted on your own infrastructure via **Docker Compose / Kubernetes**, with a Tauri desktop app and native iOS and Android apps. It supports voice calls, SMS, WhatsApp, and Signal — all routed to on-shift volunteers through a unified interface.

| Component | Implementation |
|---|---|
| Desktop app | Tauri v2 (Vite + React + TanStack Router webview) |
| Mobile apps | Native SwiftUI (iOS) and Kotlin/Compose (Android) |
| Backend | Bun + Hono + PostgreSQL |
| Blob Storage | RustFS (S3-compatible) |
| Voice | Twilio, SignalWire, Vonage, Plivo, Telnyx, Bandwidth, Asterisk, or FreeSWITCH |
| Messaging | SMS, WhatsApp Business, Signal, Telegram, RCS |
| Auth | Per-device Ed25519/X25519 keys + WebAuthn session tokens |
| Encryption | HPKE (RFC 9180: X25519-HKDF-SHA256, AES-256-GCM) |
| Transcription | Client-side Whisper (WASM) |
| i18n | i18next (see the language picker for the current list) |

## Roles

| Role | Can see | Can do |
|---|---|---|
| **Caller** | Nothing (phone/SMS/WhatsApp/Signal) | Call or message the hotline |
| **Volunteer** | Own notes, assigned conversations | Answer calls, write notes, respond to messages |
| **Reporter** | Own reports only | Submit encrypted reports with file attachments |
| **Admin** | All notes, reports, conversations, audit logs | Manage volunteers, shifts, channels, bans, settings |

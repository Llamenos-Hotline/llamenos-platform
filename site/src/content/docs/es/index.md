---
title: Documentacion
description: Aprende a desplegar, configurar y usar Llamenos.
---

## Arquitectura general

Llamenos es una aplicacion de pagina unica (SPA) que puede ejecutarse en **Cloudflare Workers** o en tu propia infraestructura via **Docker Compose / Kubernetes**. Soporta llamadas de voz, SMS, WhatsApp y Signal — todo enrutado a voluntarios en turno a traves de una interfaz unificada.

| Componente | Cloudflare | Autoalojado |
|---|---|---|
| Frontend | Vite + React + TanStack Router | Igual |
| Backend | Cloudflare Workers + 6 Durable Objects | Node.js + PostgreSQL |
| Almacenamiento | R2 | RustFS (compatible con S3) |
| Voz | Twilio, SignalWire, Vonage, Plivo o Asterisk | Igual |
| Mensajeria | SMS, WhatsApp Business, Signal | Igual |
| Autenticacion | Claves WebSocket (BIP-340 Schnorr) + WebAuthn | Igual |
| Cifrado | ECIES (secp256k1 + XChaCha20-Poly1305) | Igual |
| Transcripcion | Whisper del lado del cliente (WASM) | Whisper del lado del cliente (WASM) |
| i18n | i18next (13 idiomas) | Igual |

## Roles

| Rol | Puede ver | Puede hacer |
|---|---|---|
| **Persona que llama** | Nada (telefono/SMS/WhatsApp/Signal) | Llamar o enviar mensajes a la linea |
| **Voluntario** | Sus propias notas, conversaciones asignadas | Contestar llamadas, escribir notas, responder mensajes |
| **Reportero** | Solo sus propios reportes | Enviar reportes cifrados con archivos adjuntos |
| **Administrador** | Todas las notas, reportes, conversaciones, registros de auditoria | Gestionar voluntarios, turnos, canales, bloqueos, configuracion |

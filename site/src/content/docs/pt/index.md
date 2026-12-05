---
title: Documentacao
description: Aprenda a implantar, configurar e usar o Llamenos.
---

## Visao geral da arquitetura

Llamenos e uma aplicacao de pagina unica (SPA) que pode ser executada no **Cloudflare Workers** ou na sua propria infraestrutura via **Docker Compose / Kubernetes**. Suporta chamadas de voz, SMS, WhatsApp e Signal -- tudo roteado para voluntarios em turno atraves de uma interface unificada.

| Componente | Cloudflare | Auto-hospedado |
|---|---|---|
| Frontend | Vite + React + TanStack Router | Igual |
| Backend | Cloudflare Workers + 6 Durable Objects | Node.js + PostgreSQL |
| Armazenamento | R2 | RustFS (compativel com S3) |
| Voz | Twilio, SignalWire, Vonage, Plivo ou Asterisk | Igual |
| Mensagens | SMS, WhatsApp Business, Signal | Igual |
| Autenticacao | Chaves WebSocket (BIP-340 Schnorr) + WebAuthn | Igual |
| Criptografia | ECIES (secp256k1 + XChaCha20-Poly1305) | Igual |
| Transcricao | Whisper no lado do cliente (WASM) | Whisper no lado do cliente (WASM) |
| i18n | i18next (13 idiomas) | Igual |

## Funcoes

| Funcao | Pode ver | Pode fazer |
|---|---|---|
| **Chamador** | Nada (telefone/SMS/WhatsApp/Signal) | Ligar ou enviar mensagens para a linha |
| **Voluntario** | Suas proprias notas, conversas atribuidas | Atender chamadas, escrever notas, responder mensagens |
| **Reportero** | Apenas seus proprios reportes | Enviar reportes criptografados com anexos |
| **Administrador** | Todas as notas, reportes, conversas, logs de auditoria | Gerenciar voluntarios, turnos, canais, bloqueios, configuracoes |

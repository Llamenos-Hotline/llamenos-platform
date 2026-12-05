---
title: Documentation
description: Apprenez a deployer, configurer et utiliser Llamenos.
---

## Vue d'ensemble de l'architecture

Llamenos est une application monopage (SPA) reposant sur Cloudflare Workers et Durable Objects. Il n'y a pas de serveurs traditionnels a gerer.

| Composant | Technologie |
|---|---|
| Frontend | Vite + React + TanStack Router |
| Backend | Cloudflare Workers + Durable Objects |
| Telephonie | Twilio, SignalWire, Vonage, Plivo ou Asterisk (via l'interface TelephonyAdapter) |
| Authentification | Cles WebSocket (BIP-340 Schnorr) + WebAuthn |
| Chiffrement | ECIES (secp256k1 + XChaCha20-Poly1305) |
| Transcription | Whisper cote client (WASM) |
| i18n | i18next (12+ langues) |

## Roles

| Role | Peut voir | Peut faire |
|---|---|---|
| **Appelant** | Rien (telephone GSM) | Appeler le numero de la ligne |
| **Benevole** | Ses propres notes uniquement | Repondre aux appels, rediger des notes pendant son equipe |
| **Administrateur** | Toutes les notes, journaux d'audit, donnees d'appels | Gerer les benevoles, les equipes, les blocages, les parametres |

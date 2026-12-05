---
title: Dokümantasyon
description: Llamenos'u nasıl dağıtacağınızı, yapılandıracağınızı ve kullanacağınızı öğrenin.
---

## Mimari genel bakış

Llamenos, **Cloudflare Workers** üzerinde veya **Docker Compose / Kubernetes** aracılığıyla kendi altyapınızda çalışabilen tek sayfalık bir uygulamadır (SPA). Sesli aramalar, SMS, WhatsApp ve Signal'i destekler — hepsi tek bir arayüz üzerinden vardiyadaki gönüllülere yönlendirilir.

| Bileşen | Cloudflare | Kendi Sunucunuzda |
|---|---|---|
| Ön Yüz | Vite + React + TanStack Router | Aynı |
| Arka Yüz | Cloudflare Workers + 6 Durable Objects | Node.js + PostgreSQL |
| Blob Depolama | R2 | RustFS (S3-uyumlu) |
| Ses | Twilio, SignalWire, Vonage, Plivo veya Asterisk | Aynı |
| Mesajlaşma | SMS, WhatsApp Business, Signal | Aynı |
| Kimlik Doğrulama | WebSocket anahtar çiftleri (BIP-340 Schnorr) + WebAuthn | Aynı |
| Şifreleme | ECIES (secp256k1 + XChaCha20-Poly1305) | Aynı |
| Transkripsiyon | İstemci tarafı Whisper (WASM) | İstemci tarafı Whisper (WASM) |
| i18n | i18next (13 dil) | Aynı |

## Roller

| Rol | Görebilir | Yapabilir |
|---|---|---|
| **Arayan** | Hiçbir şey (telefon/SMS/WhatsApp/Signal) | Yardım hattını arayabilir veya mesaj gönderebilir |
| **Gönüllü** | Kendi notları, atanan konuşmalar | Çağrı yanıtlama, not yazma, mesajlara yanıt verme |
| **Muhabir** | Sadece kendi raporları | Dosya ekleri ile şifrelenmiş raporlar gönderme |
| **Yönetici** | Tüm notlar, raporlar, konuşmalar, denetim kayıtları | Gönüllüleri, vardiyaları, kanalları, yasakları, ayarları yönetme |

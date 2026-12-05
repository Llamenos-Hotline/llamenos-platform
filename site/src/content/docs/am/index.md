---
title: ዶክመንቴሽን
description: Llamenosን እንዴት ለመተግበር፣ ለማዋቀር እና ለመጠቀም እንደሚቻል ይማሩ።
---

## የአርክቴክቸር አጠቃላይ እይታ

Llamenos በCloudflare Workers ላይ ወይም በራስዎ መሰረተ-ልማት ውስጥ በDocker Compose / Kubernetes በኩል ሊሄድ የሚችል ነጠላ ገጽ መተግበሪያ (SPA) ነው። ድምፅ ጥሪዎችን፣ SMS፣ WhatsApp እና Signal ይደግፋል — ሁሉም በአንድ ወደሚገናኝ በመተግበሪያ ውስጥ ወደ ፊት ለፊት ለሚሰሩ በጎ ፈቃደኞች ይላካል።

| ክፍል | Cloudflare | ራስ-አስተናጋጅ |
|---|---|---|
| Frontend | Vite + React + TanStack Router | ተመሳሳይ |
| Backend | Cloudflare Workers + 6 Durable Objects | Node.js + PostgreSQL |
| Blob Storage | R2 | RustFS (S3-compatible) |
| Voice | Twilio, SignalWire, Vonage, Plivo, ወይም Asterisk | ተመሳሳይ |
| Messaging | SMS, WhatsApp Business, Signal | ተመሳሳይ |
| Auth | WebSocket keypairs (BIP-340 Schnorr) + WebAuthn | ተመሳሳይ |
| Encryption | ECIES (secp256k1 + XChaCha20-Poly1305) | ተመሳሳይ |
| Transcription | Client-side Whisper (WASM) | Client-side Whisper (WASM) |
| i18n | i18next (13 ቋንቋዎች) | ተመሳሳይ |

## ሚናዎች

| ሚና | ሊያይ ይችላል | ሊሰራ ይችላል |
|---|---|---|
| **ጠሪ** | ምንም (ስልክ/SMS/WhatsApp/Signal) | Hotlineን ይደውሉ ወይም መልእክት ይላኩ |
| **በጎ ፈቃደኛ** | የራስ ማስታወሻዎች፣ የተመደቡ ውይይቶች | ጥሪዎችን ይመልሱ፣ ማስታወሻዎችን ይጻፉ፣ ለመልእክቶች ይመልሱ |
| **ሪፖርተር** | የራስ ሪፖርቶች ብቻ | የተማሰኑ ሪፖርቶችን ከፋይል አባሪዎች ጋር ያስገቡ |
| **አስተዳዳሪ** | ሁሉም ማስታወሻዎች፣ ሪፖርቶች፣ ውይይቶች፣ የኦዲት ምዝግቦች | በጎ ፈቃደኞችን፣ ፊት ለፊት ሰዓታትን፣ መገናኛዎችን፣ አገዶችን፣ ቅንጅቶችን ያስተዳድሩ |

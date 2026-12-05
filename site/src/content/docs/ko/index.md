---
title: 문서
description: Llamenos를 배포, 구성 및 사용하는 방법을 알아보세요.
---

## 아키텍처 개요

Llamenos는 Cloudflare Workers와 Durable Objects를 기반으로 하는 단일 페이지 애플리케이션(SPA)입니다. 전통적인 서버를 관리할 필요가 없습니다.

| 구성 요소 | 기술 |
|---|---|
| 프론트엔드 | Vite + React + TanStack Router |
| 백엔드 | Cloudflare Workers + Durable Objects |
| 전화 서비스 | Twilio, SignalWire, Vonage, Plivo 또는 Asterisk (TelephonyAdapter 인터페이스를 통해) |
| 인증 | WebSocket 키 쌍 (BIP-340 Schnorr) + WebAuthn |
| 암호화 | ECIES (secp256k1 + XChaCha20-Poly1305) |
| 음성 변환 | 클라이언트측 Whisper (WASM) |
| 국제화 | i18next (12개 이상의 언어) |

## 역할

| 역할 | 볼 수 있는 것 | 할 수 있는 것 |
|---|---|---|
| **발신자** | 없음 (GSM 전화) | 핫라인 번호로 전화 걸기 |
| **자원봉사자** | 본인의 메모만 | 근무 중 전화 수신, 메모 작성 |
| **관리자** | 모든 메모, 감사 로그, 통화 데이터 | 자원봉사자, 근무 일정, 차단 목록, 설정 관리 |

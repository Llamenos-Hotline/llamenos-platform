---
title: 文档
description: 了解如何部署、配置和使用 Llamenos。
---

## 架构概览

Llamenos 是一个单页应用（SPA），由 Cloudflare Workers 和 Durable Objects 提供后端支持。无需管理传统服务器。

| 组件 | 技术 |
|---|---|
| 前端 | Vite + React + TanStack Router |
| 后端 | Cloudflare Workers + Durable Objects |
| 电话服务 | Twilio、SignalWire、Vonage、Plivo 或 Asterisk（通过 TelephonyAdapter 接口） |
| 认证 | WebSocket 密钥对（BIP-340 Schnorr）+ WebAuthn |
| 加密 | ECIES（secp256k1 + XChaCha20-Poly1305） |
| 语音转文字 | 客户端 Whisper（WASM） |
| 国际化 | i18next（支持 12+ 种语言） |

## 角色

| 角色 | 可查看 | 可操作 |
|---|---|---|
| **来电者** | 无（GSM 电话） | 拨打热线号码 |
| **志愿者** | 仅限自己的备注 | 在排班期间接听来电、撰写备注 |
| **管理员** | 所有备注、审计日志、通话数据 | 管理志愿者、排班、封禁列表、设置 |

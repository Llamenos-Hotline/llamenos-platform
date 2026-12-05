---
title: Tài liệu
description: Tìm hiểu cách triển khai, cấu hình và sử dụng Llamenos.
---

## Tổng quan kiến trúc

Llamenos là một ứng dụng trang đơn (SPA) được hỗ trợ bởi Cloudflare Workers và Durable Objects. Không cần quản lý máy chủ truyền thống.

| Thành phần | Công nghệ |
|---|---|
| Giao diện | Vite + React + TanStack Router |
| Máy chủ | Cloudflare Workers + Durable Objects |
| Dịch vụ điện thoại | Twilio, SignalWire, Vonage, Plivo hoặc Asterisk (thông qua giao diện TelephonyAdapter) |
| Xác thực | Cặp khóa WebSocket (BIP-340 Schnorr) + WebAuthn |
| Mã hóa | ECIES (secp256k1 + XChaCha20-Poly1305) |
| Chuyển đổi giọng nói | Whisper phía máy khách (WASM) |
| Đa ngôn ngữ | i18next (hỗ trợ 12+ ngôn ngữ) |

## Vai trò

| Vai trò | Có thể xem | Có thể thực hiện |
|---|---|---|
| **Người gọi** | Không có gì (điện thoại GSM) | Gọi đến số đường dây nóng |
| **Tình nguyện viên** | Chỉ ghi chú của mình | Nhận cuộc gọi, viết ghi chú trong ca trực |
| **Quản trị viên** | Tất cả ghi chú, nhật ký kiểm toán, dữ liệu cuộc gọi | Quản lý tình nguyện viên, ca trực, danh sách chặn, cài đặt |

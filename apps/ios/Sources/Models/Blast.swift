import SwiftUI

// MARK: - Blast
// The wire types are generated from `packages/protocol/schemas/blasts.ts` (#3138):
// `BlastResponse`, `BlastListResponse`, `BlastEnvelopeResponse`, `CreateBlastBody`,
// `SubscriberStatsResponse`. Only what the screens add to them lives here.

extension BlastResponse: Identifiable {}

extension BlastResponse {
    /// The message: the single-language body, or for one message per language the
    /// first non-empty body in language-code order. `content` is `{ body, mediaUrl? }`
    /// or a record of those keyed by language, which codegen types as one map.
    var messageBody: String? {
        if case .string(let body)? = content["body"] {
            return body.isEmpty ? nil : body
        }
        return content.sorted { $0.key < $1.key }
            .compactMap { entry -> String? in
                guard case .blastContentResponseClass(let message) = entry.value, !message.body.isEmpty else { return nil }
                return message.body
            }
            .first
    }

    var messagePreview: String {
        messageBody ?? NSLocalizedString("blast_no_content", comment: "No message content")
    }
}

extension BlastStatus {
    var icon: String {
        switch self {
        case .draft: return "pencil"
        case .sent: return "paperplane.fill"
        case .scheduled: return "clock.fill"
        case .cancelled: return "xmark.circle.fill"
        case .sending: return "arrow.up.circle.fill"
        }
    }

    var color: Color {
        switch self {
        case .draft: return .statusWarning
        case .sent: return .statusActive
        case .scheduled: return .brandAccent
        case .cancelled: return .brandDestructive
        case .sending: return .brandPrimary
        }
    }

    var displayName: String {
        switch self {
        case .draft: return NSLocalizedString("blast_status_draft", comment: "Draft")
        case .sent: return NSLocalizedString("blast_status_sent", comment: "Sent")
        case .scheduled: return NSLocalizedString("blast_status_scheduled", comment: "Scheduled")
        case .cancelled: return NSLocalizedString("blast_status_cancelled", comment: "Cancelled")
        case .sending: return NSLocalizedString("blast_status_sending", comment: "Sending")
        }
    }
}

extension ChannelEnum {
    var displayName: String {
        switch self {
        case .sms: return NSLocalizedString("blast_channel_sms", comment: "SMS")
        case .whatsapp: return NSLocalizedString("blast_channel_whatsapp", comment: "WhatsApp")
        case .signal: return NSLocalizedString("blast_channel_signal", comment: "Signal")
        }
    }
}

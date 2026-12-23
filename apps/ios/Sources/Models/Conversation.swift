import Foundation

// MARK: - ClientChannelType
// Client-only: UI display properties (iconName, displayName, badgeColorName).
// Generated `ChannelType` enum has same cases but no UI properties.

/// Messaging channel types supported by the platform (client-side enum with UI properties).
/// Named `ClientChannelType` to avoid conflict with generated `ChannelType` from protocol.
enum ClientChannelType: String, Codable, Sendable, CaseIterable {
    case sms
    case whatsapp
    case signal

    /// SF Symbol icon name for this channel.
    var iconName: String {
        switch self {
        case .sms: return "message.fill"
        case .whatsapp: return "bubble.left.and.text.bubble.right.fill"
        case .signal: return "lock.shield.fill"
        }
    }

    /// Human-readable display name.
    var displayName: String {
        switch self {
        case .sms: return "SMS"
        case .whatsapp: return "WhatsApp"
        case .signal: return "Signal"
        }
    }

    /// Tint color for the channel badge.
    var badgeColorName: String {
        switch self {
        case .sms: return "blue"
        case .whatsapp: return "green"
        case .signal: return "indigo"
        }
    }
}

// MARK: - SharedReportResponseStatus UI Extensions
// Generated `SharedReportResponseStatus` has: active, closed, waiting.
// We add displayName as an extension instead of maintaining a separate enum.

typealias ConversationStatus = SharedReportResponseStatus

extension SharedReportResponseStatus: CaseIterable {
    public static var allCases: [SharedReportResponseStatus] {
        [.active, .closed, .waiting]
    }

    var displayName: String {
        switch self {
        case .active: return NSLocalizedString("conversation_status_active", comment: "Active")
        case .closed: return NSLocalizedString("conversation_status_closed", comment: "Closed")
        case .waiting: return NSLocalizedString("conversation_status_waiting", comment: "Waiting")
        }
    }
}

// MARK: - AppConversation
// Client-only: generated `ConversationListResponseConversation` has different fields
// (contactIdentifierHash, messageCount, metadata, etc.) and uses Double for counts.

/// A messaging conversation (SMS/WhatsApp/Signal) from the API.
/// Named `AppConversation` to avoid conflict with generated `Conversation` from protocol codegen.
///
/// #1633 audit: like `ConversationMessage`, this is decoded straight from the
/// `conversations` drizzle row (`conversationResponseSchema` describes it), and
/// three of its keys did not exist on the wire. `contactHash` and `unreadCount`
/// were required and absent — `keyNotFound`, so the conversation list could not
/// decode at all — and `assignedVolunteerPubkey` was optional and absent, so
/// every conversation silently read as unassigned. The server's names are
/// `contactIdentifierHash` and `assignedTo`; it has no per-user unread count at
/// all, so that one is tolerated as absent rather than invented. Nor does it
/// track per-user read state: the `POST /api/conversations/:id/read` this
/// client used to send after loading messages was never mounted (#1701).
struct AppConversation: Codable, Identifiable, Sendable {
    let id: String
    let channelType: String
    let contactHash: String
    let assignedVolunteerPubkey: String?
    let status: String
    let lastMessageAt: String?
    let createdAt: String

    /// Absent from every server response today; `nil` means "not reported",
    /// which the UI shows as zero rather than as a decode failure.
    private let unreadCountRaw: Int?

    /// Unread messages in this conversation, 0 when the server does not say.
    var unreadCount: Int { unreadCountRaw ?? 0 }

    enum CodingKeys: String, CodingKey {
        case id, channelType, status, lastMessageAt, createdAt
        case contactHash = "contactIdentifierHash"
        case assignedVolunteerPubkey = "assignedTo"
        case unreadCountRaw = "unreadCount"
    }

    /// Parsed channel type enum.
    var channel: ClientChannelType {
        ClientChannelType(rawValue: channelType) ?? .sms
    }

    /// Parsed conversation status enum.
    var conversationStatus: ConversationStatus {
        ConversationStatus(rawValue: status) ?? .active
    }

    /// Truncated contact hash for display.
    var contactDisplayHash: String {
        guard contactHash.count > 12 else { return contactHash }
        return "\(contactHash.prefix(6))...\(contactHash.suffix(4))"
    }

    /// Parsed last message date.
    var lastMessageDate: Date? {
        guard let str = lastMessageAt else { return nil }
        return DateFormatting.parseISO(str)
    }

    /// Parsed creation date.
    var createdDate: Date? {
        DateFormatting.parseISO(createdAt)
    }

    /// Relative time string for the last message.
    var lastMessageRelativeTime: String {
        guard let date = lastMessageDate else { return "" }
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .abbreviated
        return formatter.localizedString(for: date, relativeTo: Date())
    }

}

// MARK: - ConversationMessage
// Client-only: generated `Message` uses `MessageDirection` enum and
// `MessageReaderEnvelope` instead of `RecipientEnvelope`.

/// An encrypted message within a conversation, matching the wire format.
///
/// The authoritative shape is the `messages` row the server returns verbatim —
/// `addMessage`'s 201 and `listMessages` both `c.json` the raw drizzle row
/// (apps/worker/db/schema/conversations.ts) — and `messageResponseSchema` in
/// packages/protocol/schemas/conversations.ts describes it.
///
/// #1633: this declared a required `recipientEnvelopes` and a required
/// `channelType`. The server sends neither: the column is `reader_envelopes`
/// → `readerEnvelopes`, and a message row has no channel at all (the channel
/// belongs to the conversation). Both were `keyNotFound` on decode.
///
/// That was unreachable until the encoder fix in this change: while iOS
/// snake_cased its request keys the send 400'd first, so the response was never
/// decoded. Once the send validated, the message was stored and delivered and
/// *then* the decode threw — telling the volunteer a delivered reply had failed
/// and inviting a retry that double-sends to a caller on a crisis line. A
/// renamed request key obliges you to check the response model on the same
/// endpoint; `APIServiceResponseDecodingTests` now pins it.
struct ConversationMessage: Codable, Identifiable, Sendable {
    let id: String
    let conversationId: String
    let direction: String
    /// 2 for a conversation's message (#2961, wire §2.7): `encryptedContent` is the
    /// `message` tier's blob and `headers` open it — the thread's key generation, or
    /// its reader groups. 1 only for a report's message, opened through `readerEnvelopes`.
    let cryptoFormat: Int
    let encryptedContent: String
    let readerEnvelopes: [RecipientEnvelope]
    let headers: [SealedHeader]
    let createdAt: String
    let readAt: String?
    /// Delivery state of an outbound message — `pending`, `sent`, `delivered`, `read` or
    /// `failed`. The server sets `failed` when the carrier refused the message.
    let status: String?

    /// Whether the message has been read.
    var isRead: Bool { readAt != nil }

    /// Whether the server could not hand this outbound message to the carrier. The thread
    /// has to say so (#2500): a reply that looks sent when the provider never took it is
    /// how a caller in crisis goes unanswered.
    var deliveryFailed: Bool { status == "failed" }

    /// Whether this is an inbound message.
    var isInbound: Bool { direction == "inbound" }

    // No `channel` accessor: a message row carries no channel. The channel belongs to
    // the conversation (`AppConversation.channel`), which is what the views already use.
}

// MARK: - ConversationsListResponse

/// API response wrapper for the conversations list.
struct ConversationsListResponse: Codable, Sendable {
    let conversations: [AppConversation]
}

// MARK: - ConversationMessagesResponse

/// API response wrapper for a conversation's messages.
struct ConversationMessagesResponse: Codable, Sendable {
    let messages: [ConversationMessage]
}

// MARK: - SendMessageRequest

/// Request body for `POST /api/conversations/:id/messages`.
///
/// An outbound message on an SMS / WhatsApp / Signal conversation carries TWO things
/// (#2500): the sealed copy for the thread's readers (`sealed`, the `message` tier of
/// document `id`, sealed to the thread's key generation — #2961, wire §2.7) and the
/// plaintext the carrier transmits (`plaintextForSending`). The server keeps no
/// plaintext, so it cannot rebuild the second from the first, and refuses (422) a send
/// without it. Build a reply with `reply(id:sealed:text:channelType:)`, which decides
/// both from the channel, so no call site chooses.
struct SendMessageRequest: Encodable, Sendable {
    /// The message's id, chosen here: the sealed tier's content AAD binds it.
    let id: String
    /// `nil` while a reader group awaits a removal rotation and the keyring refused to
    /// seal a reply the carrier transmits: the server seals it, as it seals inbound (#3247).
    let sealed: SealedTier?
    /// What the carrier transmits. The server hands it to the provider and discards it.
    /// `nil` on a thread no carrier transmits: its text exists only in the app.
    let plaintextForSending: String?

    /// A reply on a `channelType` thread: the plaintext goes only where a carrier transmits it.
    static func reply(id: String, sealed: SealedTier?, text: String, channelType: String) -> SendMessageRequest {
        SendMessageRequest(
            id: id,
            sealed: sealed,
            plaintextForSending: SealedConstants.carrierTransmits(channelType) ? text : nil
        )
    }
}

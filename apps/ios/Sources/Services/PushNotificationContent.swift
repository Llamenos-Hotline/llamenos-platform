import Foundation
import UserNotifications

// Compiled into BOTH the app and the notification service extension (#747) — Foundation
// and UserNotifications only. The extension's whole behaviour is `PushNotificationDelivery`;
// `NotificationService` is a shell around it so the app's unit tests exercise the real thing.

// MARK: - PushNotificationKind

/// The wake types the server sends (`PushNotificationType` in the worker) plus the
/// legacy `incoming_call` the app's tap routing already understands.
enum PushNotificationKind: Equatable, Sendable {
    case incomingCall
    case message
    case voicemail
    case shiftReminder
    case assignment
    case incident
    /// Anything unrecognised — and every failure. Shown as "new activity".
    case generic

    init(wakeType: String) {
        switch wakeType {
        case "incoming_call": self = .incomingCall
        case "message": self = .message
        case "voicemail": self = .voicemail
        case "shift_reminder": self = .shiftReminder
        case "assignment": self = .assignment
        case "incident": self = .incident
        default: self = .generic
        }
    }
}

// MARK: - PushNotificationContent

/// What the lock screen shows for one push, and the metadata a tap needs.
///
/// The text is LOCALIZED GENERIC copy chosen by the push's type — never a value taken
/// from the payload. The wake tier carries ids and a type, no caller or message content,
/// and the full tier (`encryptedFull`, with `previewText`) is opened only by the unlocked
/// app, so there is nothing sensitive to show on a locked phone and nothing here to leak.
struct PushNotificationContent: Equatable {
    let kind: PushNotificationKind
    let title: String
    let body: String
    /// Merged into the notification's `userInfo`. Same keys the app's tap handler reads
    /// (`hubId`, `deepLinkType`, `deepLinkEntityId`).
    let routing: [String: String]

    /// The opaque notification for every failure: a locked device, a missing key, a
    /// malformed or tampered payload. It says only that something happened, and carries
    /// no routing — a tap opens the app, which fetches what is new once unlocked.
    static var generic: PushNotificationContent {
        PushNotificationContent(
            kind: .generic,
            title: NSLocalizedString("app_name", comment: "App name"),
            body: NSLocalizedString("notification_new_activity", comment: "Generic: you have new activity"),
            routing: [:]
        )
    }

    static func make(for payload: WakePayload) -> PushNotificationContent {
        let kind = PushNotificationKind(wakeType: payload.type)
        let appName = NSLocalizedString("app_name", comment: "App name")

        switch kind {
        case .generic:
            return .generic

        case .incident:
            // The content-free incident push (B-INCIDENTS): no hub, no category, no count.
            // Its hubId is deliberately NOT copied, so the tap opens the incident view —
            // which lists every member hub — without switching the active hub.
            return PushNotificationContent(
                kind: kind,
                title: appName,
                body: NSLocalizedString("incident_push", comment: "There is activity on your hotline that needs a look."),
                routing: ["deepLinkType": PushNotificationContent.incidentDeepLinkType]
            )

        case .incomingCall:
            return PushNotificationContent(
                kind: kind,
                title: NSLocalizedString("notification_incoming_call", comment: "Incoming Call"),
                body: NSLocalizedString("notification_call_body", comment: "A caller needs assistance"),
                routing: routing(for: payload, entityId: payload.entityId ?? payload.callId)
            )

        case .message:
            return PushNotificationContent(
                kind: kind,
                title: appName,
                body: NSLocalizedString("notification_new_message", comment: "Generic: you have a new message"),
                routing: routing(for: payload, entityId: payload.entityId ?? payload.conversationId)
            )

        case .voicemail:
            return PushNotificationContent(
                kind: kind,
                title: appName,
                body: NSLocalizedString("notification_new_voicemail", comment: "Generic: you have a new voicemail"),
                routing: routing(for: payload, entityId: payload.entityId)
            )

        case .shiftReminder:
            return PushNotificationContent(
                kind: kind,
                title: appName,
                body: NSLocalizedString("notification_shift_reminder", comment: "Generic: your shift is starting soon"),
                routing: routing(for: payload, entityId: payload.entityId ?? payload.shiftId)
            )

        case .assignment:
            return PushNotificationContent(
                kind: kind,
                title: appName,
                body: NSLocalizedString("notification_new_assignment", comment: "Generic: you have a new assignment"),
                routing: routing(for: payload, entityId: payload.entityId ?? payload.conversationId)
            )
        }
    }

    /// `deepLinkType` the app's tap handler recognises as the incident push.
    static let incidentDeepLinkType = "incident"

    /// The routing a tap needs, for every kind but the incident push. `hubId` is carried so
    /// the TAP (an explicit user action) can switch hub context — a push is never allowed
    /// to, and nothing here does.
    private static func routing(for payload: WakePayload, entityId: String?) -> [String: String] {
        var result = ["deepLinkType": payload.type]
        if let hubId = payload.hubId { result["hubId"] = hubId }
        if let entityId { result["deepLinkEntityId"] = entityId }
        return result
    }

    /// Write this content onto a mutable notification, keeping everything else the push
    /// carried — in particular `encrypted` and `encryptedFull`, which the unlocked app
    /// still needs (`encryptedFull` stays sealed; nothing here opens it).
    func apply(to content: UNMutableNotificationContent) {
        content.title = title
        content.body = body
        // Never inherit text the system may have placed there.
        content.subtitle = ""
        var userInfo = content.userInfo
        for (key, value) in routing { userInfo[key] = value }
        content.userInfo = userInfo
    }
}

// MARK: - PushNotificationDelivery

/// Turns one APNs push into the notification the user sees, and hands it to the system
/// EXACTLY ONCE — whichever of "decryption finished" and "the system's deadline arrived"
/// happens first. A second call to the content handler is a documented misuse of the API,
/// and a missed one drops the push, so the once-guard is the point of this type.
///
/// The best attempt is the opaque generic notification from the first instant; a decrypted
/// type-specific one replaces it only if it is ready before the deadline.
final class PushNotificationDelivery: @unchecked Sendable {
    typealias Decrypt = @Sendable (_ encrypted: String) throws -> WakePayload
    typealias ContentHandler = @Sendable (UNNotificationContent) -> Void

    private let lock = NSLock()
    private let original: UNNotificationContent
    private let decrypt: Decrypt
    private let log: @Sendable (String) -> Void
    private var contentHandler: ContentHandler?
    private var best: UNNotificationContent

    /// How many times the content handler has run (0 or 1). Exposed for tests.
    private(set) var deliveryCount = 0

    init(request: UNNotificationRequest,
         decrypt: @escaping Decrypt,
         log: @escaping @Sendable (String) -> Void = { _ in },
         contentHandler: @escaping ContentHandler) {
        original = request.content
        self.decrypt = decrypt
        self.log = log
        self.contentHandler = contentHandler
        best = PushNotificationDelivery.build(.generic, from: request.content)
    }

    /// Decrypt and deliver. Synchronous: the open is one HPKE operation.
    func start() {
        guard let encrypted = original.userInfo["encrypted"] as? String else {
            log("no-encrypted-field")
            finish()
            return
        }
        do {
            let payload = try decrypt(encrypted)
            replaceBest(with: PushNotificationDelivery.build(.make(for: payload), from: original))
        } catch let error as WakePayloadError {
            log(error.logLabel)
        } catch {
            log("unexpected-error")
        }
        finish()
    }

    /// The system's deadline (`serviceExtensionTimeWillExpire`): deliver the best attempt now.
    func timeWillExpire() {
        finish()
    }

    private func replaceBest(with content: UNNotificationContent) {
        lock.lock()
        defer { lock.unlock() }
        if contentHandler != nil { best = content }
    }

    private func finish() {
        lock.lock()
        guard let handler = contentHandler else {
            lock.unlock()
            return
        }
        contentHandler = nil
        deliveryCount += 1
        let content = best
        lock.unlock()
        handler(content)
    }

    private static func build(_ content: PushNotificationContent,
                              from original: UNNotificationContent) -> UNNotificationContent {
        let mutable = (original.mutableCopy() as? UNMutableNotificationContent) ?? UNMutableNotificationContent()
        content.apply(to: mutable)
        return mutable
    }
}

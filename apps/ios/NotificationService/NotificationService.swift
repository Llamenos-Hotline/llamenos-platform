import UserNotifications
import os

/// The notification service extension (#747).
///
/// Every alert push from the server carries `mutable-content`, so iOS runs this before the
/// notification is shown. It opens the push-wake tier (`encrypted`) with the device wake
/// key and replaces the placeholder with localized GENERIC copy chosen by the push's type.
/// It never shows `previewText` and never opens `encryptedFull`: that tier is sealed to the
/// device identity key, which this process cannot reach, and stays in the notification's
/// `userInfo` for the unlocked app.
///
/// Whatever goes wrong — before first unlock, no key, a malformed or tampered payload —
/// the user gets the same opaque "new activity" notification. All the behaviour lives in
/// `PushNotificationDelivery` (shared with the app's unit tests); this class only wires the
/// system's two callbacks to it.
final class NotificationService: UNNotificationServiceExtension {
    private static let log = Logger(subsystem: "org.llamenos.hotline.notification-service", category: "Push")

    private var delivery: PushNotificationDelivery?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        let decryptor = WakePayloadDecryptor.standard()
        let delivery = PushNotificationDelivery(
            request: request,
            decrypt: { try decryptor.decrypt(encrypted: $0) },
            // A value-free label only: never the payload, the key or the error's text.
            log: { Self.log.error("wake push shown generically: \($0, privacy: .public)") },
            contentHandler: contentHandler
        )
        self.delivery = delivery
        delivery.start()
    }

    /// The system is about to terminate the extension. Hand over the best attempt — the
    /// generic notification, or the type-specific one if it was already ready. The delivery
    /// completes at most once, so this is safe even when `didReceive` has already finished.
    override func serviceExtensionTimeWillExpire() {
        delivery?.timeWillExpire()
    }
}

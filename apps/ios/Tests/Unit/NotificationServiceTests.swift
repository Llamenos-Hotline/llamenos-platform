import Foundation
import Security
import UserNotifications
import XCTest
@testable import Llamenos

// Notification service extension (#747).
//
// The extension's behaviour is `PushNotificationDelivery` + `WakePayloadDecryptor`, compiled
// into both the extension and the app, so these drive the real code with the real crate:
// payloads are sealed with `mobileShapeSeal(.pushWake)` and opened through the same
// FFI the extension calls. Nothing here stubs HPKE.

// MARK: - Fixtures

private enum Fixture {
    /// A fresh random wake keypair: (secret hex, public hex).
    static func wakeKey() throws -> (secret: String, pub: String) {
        var bytes = [UInt8](repeating: 0, count: 32)
        XCTAssertEqual(SecRandomCopyBytes(kSecRandomDefault, 32, &bytes), errSecSuccess)
        let secret = bytes.map { String(format: "%02x", $0) }.joined()
        return (secret, try getPublicKey(secretKeyHex: secret))
    }

    static func hex(_ string: String) -> String {
        string.utf8.map { String(format: "%02x", $0) }.joined()
    }

    /// The `encrypted` value the server puts in the push: the JSON envelope `{enc, ct}`.
    static func seal(_ plaintext: String, to pub: String, shape: Shape = .pushWake) throws -> String {
        let envelope = try mobileShapeSeal(
            shape: shape, recipientPubkeyHex: pub, aadFields: [], plaintextHex: hex(plaintext)
        )
        return String(decoding: try JSONEncoder().encode(envelope), as: UTF8.self)
    }

    static func wakeJSON(_ fields: [String: String]) -> String {
        let data = try! JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys])
        return String(decoding: data, as: UTF8.self)
    }

    static func decryptor(secret: String) -> WakePayloadDecryptor {
        WakePayloadDecryptor(readKey: { Data(secret.utf8) })
    }

    static func request(userInfo: [AnyHashable: Any]) -> UNNotificationRequest {
        let content = UNMutableNotificationContent()
        content.title = "placeholder"
        content.userInfo = userInfo
        return UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
    }
}

/// Collects what the extension hands to the system, and how many times.
private final class Delivered: @unchecked Sendable {
    private let lock = NSLock()
    private var contents: [UNNotificationContent] = []
    func record(_ content: UNNotificationContent) {
        lock.lock(); contents.append(content); lock.unlock()
    }
    var all: [UNNotificationContent] { lock.lock(); defer { lock.unlock() }; return contents }
    var count: Int { all.count }
    var only: UNNotificationContent? { all.count == 1 ? all[0] : nil }
}

// MARK: - Decryption (real HPKE)

final class WakePayloadDecryptorTests: XCTestCase {

    func testOpensEveryWakeTypeWithTheWakeKey() throws {
        let key = try Fixture.wakeKey()
        for type in ["message", "voicemail", "shift_reminder", "assignment", "incident"] {
            let encrypted = try Fixture.seal(
                Fixture.wakeJSON(["hubId": "hub-1", "type": type, "conversationId": "conv-1"]), to: key.pub
            )
            let payload = try Fixture.decryptor(secret: key.secret).decrypt(encrypted: encrypted)
            XCTAssertEqual(payload.type, type)
            XCTAssertEqual(payload.hubId, "hub-1")
            XCTAssertEqual(payload.conversationId, "conv-1")
        }
    }

    func testTamperedCiphertextFailsAsDecryptionFailed() throws {
        let key = try Fixture.wakeKey()
        let sealed = try Fixture.seal(Fixture.wakeJSON(["hubId": "h", "type": "message"]), to: key.pub)
        let original = try JSONDecoder().decode(HpkeEnvelope.self, from: Data(sealed.utf8))
        // Flip the last hex digit of the ciphertext (its AEAD tag).
        let flipped = String(original.ct.dropLast()) + (original.ct.last == "0" ? "1" : "0")
        let envelope = HpkeEnvelope(enc: original.enc, ct: flipped)
        let tampered = String(decoding: try JSONEncoder().encode(envelope), as: UTF8.self)

        XCTAssertThrowsError(try Fixture.decryptor(secret: key.secret).decrypt(encrypted: tampered)) {
            XCTAssertEqual($0 as? WakePayloadError, .decryptionFailed)
        }
    }

    func testMalformedEnvelopesFailAsMalformedEnvelope() throws {
        let key = try Fixture.wakeKey()
        for bad in ["", "not json", "{}", #"{"enc":"","ct":""}"#, #"{"enc":"aa"}"#, "[1,2,3]"] {
            XCTAssertThrowsError(try Fixture.decryptor(secret: key.secret).decrypt(encrypted: bad), bad) {
                XCTAssertEqual($0 as? WakePayloadError, .malformedEnvelope, bad)
            }
        }
    }

    func testWellFormedEnvelopeOfGarbageFailsAsDecryptionFailed() throws {
        let key = try Fixture.wakeKey()
        let garbage = #"{"enc":"00","ct":"00"}"#
        XCTAssertThrowsError(try Fixture.decryptor(secret: key.secret).decrypt(encrypted: garbage)) {
            XCTAssertEqual($0 as? WakePayloadError, .decryptionFailed)
        }
    }

    func testWrongWakeKeyFails() throws {
        let sender = try Fixture.wakeKey()
        let other = try Fixture.wakeKey()
        let encrypted = try Fixture.seal(Fixture.wakeJSON(["hubId": "h", "type": "message"]), to: sender.pub)
        XCTAssertThrowsError(try Fixture.decryptor(secret: other.secret).decrypt(encrypted: encrypted)) {
            XCTAssertEqual($0 as? WakePayloadError, .decryptionFailed)
        }
    }

    /// The full tier is sealed as a different shape (and to the device identity key). Even
    /// sealed to the wake PUBLIC key, the wake key must not open it: the crate refuses every
    /// shape but `pushWake` under it, so the extension cannot read `previewText`.
    func testWakeKeyDoesNotOpenTheFullTier() throws {
        let key = try Fixture.wakeKey()
        let full = try Fixture.seal(
            Fixture.wakeJSON(["hubId": "h", "type": "message", "previewText": "SECRET-PREVIEW"]),
            to: key.pub, shape: .pushFull
        )
        XCTAssertThrowsError(try Fixture.decryptor(secret: key.secret).decrypt(encrypted: full)) {
            XCTAssertEqual($0 as? WakePayloadError, .decryptionFailed)
        }

        // And the crate itself refuses a non-wake shape under the wake key.
        try mobileLoadWakeKey(secretHex: key.secret)
        defer { mobileClearWakeKey() }
        let envelope = try JSONDecoder().decode(HpkeEnvelope.self, from: Data(full.utf8))
        XCTAssertThrowsError(try mobileShapeOpenWithWakeKey(shape: .pushFull, envelope: envelope))
    }

    func testUnavailableKeyFailsWithTheReason() throws {
        let key = try Fixture.wakeKey()
        let encrypted = try Fixture.seal(Fixture.wakeJSON(["hubId": "h", "type": "message"]), to: key.pub)
        for reason in [WakeKeyReadError.missing, .lockedBeforeFirstUnlock, .failed(errSecAuthFailed)] {
            let decryptor = WakePayloadDecryptor(readKey: { throw reason })
            XCTAssertThrowsError(try decryptor.decrypt(encrypted: encrypted)) {
                XCTAssertEqual($0 as? WakePayloadError, .keyUnavailable(reason))
            }
        }
    }

    func testDecryptedNonWakePlaintextFailsAsMalformedPayload() throws {
        let key = try Fixture.wakeKey()
        for plaintext in ["hello", "[1]", "{}", #"{"type":""}"#, #"{"type":5}"#] {
            let encrypted = try Fixture.seal(plaintext, to: key.pub)
            XCTAssertThrowsError(try Fixture.decryptor(secret: key.secret).decrypt(encrypted: encrypted), plaintext) {
                XCTAssertEqual($0 as? WakePayloadError, .malformedPayload, plaintext)
            }
        }
    }

    /// The key is resident in the crate only for the length of one open — success or not.
    func testWakeKeyIsClearedFromCrateStateAfterEveryOpen() throws {
        let key = try Fixture.wakeKey()
        let good = try Fixture.seal(Fixture.wakeJSON(["hubId": "h", "type": "message"]), to: key.pub)

        mobileClearWakeKey()
        _ = try Fixture.decryptor(secret: key.secret).decrypt(encrypted: good)
        XCTAssertFalse(mobileHasWakeKey(), "wake key stayed loaded after a successful open")

        _ = try? Fixture.decryptor(secret: key.secret).decrypt(encrypted: #"{"enc":"00","ct":"00"}"#)
        XCTAssertFalse(mobileHasWakeKey(), "wake key stayed loaded after a failed open")
    }

    func testConstantTimeEqualityComparesEveryByteAndLength() {
        let key = Data("0123456789abcdef".utf8)
        XCTAssertTrue(key.isEqualInConstantTime(to: Data("0123456789abcdef".utf8)))
        XCTAssertTrue(Data().isEqualInConstantTime(to: Data()))
        // A difference in the first, middle and last byte must each be detected.
        for index in [0, 7, key.count - 1] {
            var other = key
            other[index] ^= 0x01
            XCTAssertFalse(key.isEqualInConstantTime(to: other), "byte \(index)")
        }
        // A strict prefix, an extension, and an empty operand differ by length alone.
        XCTAssertFalse(key.isEqualInConstantTime(to: key.dropLast()))
        XCTAssertFalse(key.isEqualInConstantTime(to: key + Data([0])))
        XCTAssertFalse(key.isEqualInConstantTime(to: Data()))
    }

    func testReadKeyBufferIsZeroizedByTheCaller() {
        var data = Data("deadbeef".utf8)
        data.zeroize()
        XCTAssertEqual(data, Data(repeating: 0, count: 8))
    }
}

// MARK: - Content

final class PushNotificationContentTests: XCTestCase {

    private func payload(_ type: String, hub: String? = "hub-secret-7", extra: [String: String] = [:]) throws -> WakePayload {
        var fields = ["type": type]
        if let hub { fields["hubId"] = hub }
        for (key, value) in extra { fields[key] = value }
        return try WakePayload(json: Data(Fixture.wakeJSON(fields).utf8))
    }

    private func localized(_ key: String) -> String { NSLocalizedString(key, comment: "") }

    func testEveryWakeTypeHasItsOwnLocalizedGenericText() throws {
        let expectedBodyKey: [String: String] = [
            "message": "notification_new_message",
            "voicemail": "notification_new_voicemail",
            "shift_reminder": "notification_shift_reminder",
            "assignment": "notification_new_assignment",
            "incident": "incident_push",
            "incoming_call": "notification_call_body",
        ]
        var bodies = Set<String>()
        for (type, key) in expectedBodyKey {
            let content = PushNotificationContent.make(for: try payload(type))
            XCTAssertEqual(content.body, localized(key), type)
            XCTAssertNotEqual(content.body, key, "\(type): the key itself was shown — the string is missing")
            XCTAssertFalse(content.title.isEmpty, type)
            bodies.insert(content.body)
        }
        XCTAssertEqual(bodies.count, expectedBodyKey.count, "every type reads differently")
    }

    func testUnknownTypeIsTheOpaqueGenericContentWithNoRouting() throws {
        let content = PushNotificationContent.make(for: try payload("totally_new_type", extra: ["conversationId": "c"]))
        XCTAssertEqual(content, PushNotificationContent.generic)
        XCTAssertEqual(content.body, localized("notification_new_activity"))
        XCTAssertTrue(content.routing.isEmpty)
    }

    func testRoutingMetadataIsPreservedForTheTapHandler() throws {
        let message = PushNotificationContent.make(
            for: try payload("message", extra: ["conversationId": "conv-9"])
        )
        XCTAssertEqual(message.routing, ["hubId": "hub-secret-7", "deepLinkType": "message", "deepLinkEntityId": "conv-9"])

        let call = PushNotificationContent.make(for: try payload("incoming_call", extra: ["callId": "ref-3"]))
        XCTAssertEqual(call.routing["deepLinkEntityId"], "ref-3")
        XCTAssertEqual(call.routing["deepLinkType"], "incoming_call")
        XCTAssertEqual(call.routing["hubId"], "hub-secret-7")

        let shift = PushNotificationContent.make(for: try payload("shift_reminder", extra: ["shiftId": "s-1"]))
        XCTAssertEqual(shift.routing["deepLinkEntityId"], "s-1")

        let voicemail = PushNotificationContent.make(for: try payload("voicemail"))
        XCTAssertEqual(voicemail.routing, ["hubId": "hub-secret-7", "deepLinkType": "voicemail"])
    }

    /// The incident push opens the cross-hub incident view; a hub id in the payload must
    /// never reach `userInfo`, because the tap handler would switch hub on it.
    func testIncidentCarriesNoHubSoATapDoesNotSwitchHub() throws {
        let content = PushNotificationContent.make(for: try payload("incident", extra: ["conversationId": "c"]))
        XCTAssertEqual(content.routing, ["deepLinkType": "incident"])
        XCTAssertNil(content.routing["hubId"])
        XCTAssertNil(content.routing["deepLinkEntityId"])
    }

    /// What the extension writes is what the app's tap handler opens (#4301): every type the
    /// server sends leads somewhere, with the item where the push names one.
    func testEveryPushTypeRoutesToADestination() throws {
        let cases: [(type: String, extra: [String: String], destination: DeepLink)] = [
            ("message", ["conversationId": "c1"], .conversations(id: "c1")),
            ("assignment", ["conversationId": "c2"], .conversations(id: "c2")),
            ("voicemail", [:], .calls(id: nil)),
            ("shift_reminder", ["shiftId": "s1"], .shifts),
            ("incoming_call", ["callId": "ref-1"], .dashboard),
        ]
        for (type, extra, destination) in cases {
            let routing = PushNotificationContent.make(for: try payload(type, extra: extra)).routing
            let link = DeepLink(
                notificationType: try XCTUnwrap(routing["deepLinkType"], type),
                entityId: routing["deepLinkEntityId"]
            )
            XCTAssertEqual(link, destination, type)
        }
        // The incident push is not a DeepLink: the tap handler opens the cross-hub incident view.
        let incident = PushNotificationContent.make(for: try payload("incident"))
        XCTAssertEqual(incident.routing["deepLinkType"], PushNotificationContent.incidentDeepLinkType)
    }

    /// No value out of the payload — hub, conversation, channel, shift, time, call ref —
    /// may appear in the text shown on the lock screen.
    func testNoPayloadValueEverReachesTheShownText() throws {
        let secrets = ["HUB-ID-SECRET", "CONV-SECRET", "sms-secret-channel", "SHIFT-SECRET",
                       "2099-01-01T00:00:00Z", "CALL-REF-SECRET", "ENTITY-SECRET"]
        for type in ["message", "voicemail", "shift_reminder", "assignment", "incident", "incoming_call", "other"] {
            let content = PushNotificationContent.make(for: try WakePayload(json: Data(Fixture.wakeJSON([
                "type": type, "hubId": secrets[0], "conversationId": secrets[1], "channelType": secrets[2],
                "shiftId": secrets[3], "startsAt": secrets[4], "callId": secrets[5], "entityId": secrets[6],
                "previewText": "PREVIEW-SECRET", "title": "TITLE-SECRET", "body": "BODY-SECRET",
            ]).utf8)))
            for secret in secrets + ["PREVIEW-SECRET", "TITLE-SECRET", "BODY-SECRET"] {
                XCTAssertFalse(content.title.contains(secret), "\(type) title")
                XCTAssertFalse(content.body.contains(secret), "\(type) body")
            }
        }
    }

    func testApplyKeepsTheSealedFullTierAndAddsOnlyRouting() throws {
        let mutable = UNMutableNotificationContent()
        mutable.userInfo = ["encrypted": "wake-envelope", "encryptedFull": "full-envelope"]
        PushNotificationContent.make(for: try payload("message", extra: ["conversationId": "c1"])).apply(to: mutable)

        XCTAssertEqual(mutable.userInfo["encryptedFull"] as? String, "full-envelope", "must stay sealed for the unlocked app")
        XCTAssertEqual(mutable.userInfo["encrypted"] as? String, "wake-envelope")
        XCTAssertEqual(mutable.userInfo["deepLinkEntityId"] as? String, "c1")
        XCTAssertEqual(mutable.subtitle, "")
    }

    func testEveryNewStringIsPresentInTheCatalogue() {
        for key in ["notification_new_activity", "notification_new_message", "notification_new_voicemail",
                    "notification_shift_reminder", "notification_new_assignment", "incident_push", "app_name"] {
            XCTAssertNotEqual(NSLocalizedString(key, value: "MISSING", comment: ""), "MISSING", key)
        }
    }
}

// MARK: - Delivery (the extension's behaviour)

final class PushNotificationDeliveryTests: XCTestCase {

    private func delivery(
        userInfo: [AnyHashable: Any],
        delivered: Delivered,
        decrypt: @escaping PushNotificationDelivery.Decrypt
    ) -> PushNotificationDelivery {
        PushNotificationDelivery(
            request: Fixture.request(userInfo: userInfo),
            decrypt: decrypt,
            contentHandler: { delivered.record($0) }
        )
    }

    private var genericBody: String { PushNotificationContent.generic.body }

    func testEndToEndWithRealHpkeShowsTypeSpecificGenericContent() throws {
        let key = try Fixture.wakeKey()
        let wake = try Fixture.seal(
            Fixture.wakeJSON(["hubId": "hub-5", "type": "message", "conversationId": "conv-5"]), to: key.pub
        )
        let decryptor = Fixture.decryptor(secret: key.secret)
        let delivered = Delivered()
        delivery(
            userInfo: ["encrypted": wake, "encryptedFull": "still-sealed"],
            delivered: delivered,
            decrypt: { try decryptor.decrypt(encrypted: $0) }
        ).start()

        let content = try XCTUnwrap(delivered.only)
        XCTAssertEqual(content.body, NSLocalizedString("notification_new_message", comment: ""))
        XCTAssertEqual(content.userInfo["hubId"] as? String, "hub-5")
        XCTAssertEqual(content.userInfo["deepLinkType"] as? String, "message")
        XCTAssertEqual(content.userInfo["deepLinkEntityId"] as? String, "conv-5")
        XCTAssertEqual(content.userInfo["encryptedFull"] as? String, "still-sealed")
    }

    func testPreviewTextInTheFullTierNeverReachesTheLockScreen() throws {
        let wakeKey = try Fixture.wakeKey()
        let deviceKey = try Fixture.wakeKey() // stands in for the device identity key
        let wake = try Fixture.seal(Fixture.wakeJSON(["hubId": "h", "type": "message"]), to: wakeKey.pub)
        let full = try Fixture.seal(
            Fixture.wakeJSON(["hubId": "h", "type": "message", "previewText": "PRIVATE-PREVIEW"]),
            to: deviceKey.pub, shape: .pushFull
        )
        let decryptor = Fixture.decryptor(secret: wakeKey.secret)
        let delivered = Delivered()
        delivery(userInfo: ["encrypted": wake, "encryptedFull": full], delivered: delivered,
                 decrypt: { try decryptor.decrypt(encrypted: $0) }).start()

        let content = try XCTUnwrap(delivered.only)
        XCTAssertFalse(content.body.contains("PRIVATE-PREVIEW"))
        XCTAssertFalse(content.title.contains("PRIVATE-PREVIEW"))
        // The sealed envelope rides along untouched for the unlocked app; it is ciphertext.
        XCTAssertEqual(content.userInfo["encryptedFull"] as? String, full)
        XCTAssertFalse(full.contains("PRIVATE-PREVIEW"))
    }

    func testEveryFailureShowsTheSameOpaqueNewActivityContentOnce() throws {
        let failures: [WakePayloadError] = [
            .keyUnavailable(.lockedBeforeFirstUnlock), .keyUnavailable(.missing), .keyUnavailable(.failed(-1)),
            .malformedEnvelope, .decryptionFailed, .malformedPayload,
        ]
        for failure in failures {
            let delivered = Delivered()
            delivery(userInfo: ["encrypted": "x"], delivered: delivered, decrypt: { _ in throw failure }).start()
            let content = try XCTUnwrap(delivered.only, "\(failure)")
            XCTAssertEqual(content.body, genericBody, "\(failure)")
            XCTAssertNil(content.userInfo["hubId"], "\(failure): a failed push must not route")
            XCTAssertNil(content.userInfo["deepLinkType"], "\(failure)")
        }
    }

    func testAnUnexpectedErrorIsAlsoOpaque() throws {
        struct Surprise: Error {}
        let delivered = Delivered()
        delivery(userInfo: ["encrypted": "x"], delivered: delivered, decrypt: { _ in throw Surprise() }).start()
        XCTAssertEqual(try XCTUnwrap(delivered.only).body, genericBody)
    }

    func testAPushWithNoEncryptedFieldIsGeneric() throws {
        let delivered = Delivered()
        delivery(userInfo: ["aps": ["badge": 1]], delivered: delivered, decrypt: { _ in
            XCTFail("nothing to decrypt"); throw WakePayloadError.malformedEnvelope
        }).start()
        XCTAssertEqual(try XCTUnwrap(delivered.only).body, genericBody)
    }

    func testFailureLogsOnlyAValueFreeLabel() {
        let logged = LockedBox<[String]>([])
        let delivered = Delivered()
        PushNotificationDelivery(
            request: Fixture.request(userInfo: ["encrypted": "SECRET-ENVELOPE-TEXT"]),
            decrypt: { _ in throw WakePayloadError.keyUnavailable(.lockedBeforeFirstUnlock) },
            log: { message in logged.mutate { $0.append(message) } },
            contentHandler: { delivered.record($0) }
        ).start()
        XCTAssertEqual(logged.value, ["before-first-unlock"])
    }

    // MARK: Deadline

    func testDeadlineBeforeStartDeliversGenericOnceAndALaterStartDoesNotDeliverAgain() throws {
        let key = try Fixture.wakeKey()
        let wake = try Fixture.seal(Fixture.wakeJSON(["hubId": "h", "type": "message"]), to: key.pub)
        let decryptor = Fixture.decryptor(secret: key.secret)
        let delivered = Delivered()
        let service = delivery(userInfo: ["encrypted": wake], delivered: delivered, decrypt: { try decryptor.decrypt(encrypted: $0) })

        service.timeWillExpire()
        service.start()
        service.timeWillExpire()

        XCTAssertEqual(delivered.count, 1)
        XCTAssertEqual(try XCTUnwrap(delivered.only).body, genericBody, "best attempt at the deadline is the generic content")
    }

    func testStartThenDeadlineCompletesExactlyOnce() throws {
        let key = try Fixture.wakeKey()
        let wake = try Fixture.seal(Fixture.wakeJSON(["hubId": "h", "type": "voicemail"]), to: key.pub)
        let decryptor = Fixture.decryptor(secret: key.secret)
        let delivered = Delivered()
        let service = delivery(userInfo: ["encrypted": wake], delivered: delivered, decrypt: { try decryptor.decrypt(encrypted: $0) })

        service.start()
        service.timeWillExpire()
        service.timeWillExpire()

        XCTAssertEqual(delivered.count, 1)
        XCTAssertEqual(try XCTUnwrap(delivered.only).body, NSLocalizedString("notification_new_voicemail", comment: ""))
    }

    /// The deadline arriving while decryption is still running: the generic content goes out
    /// once, and the decryption finishing afterwards must not call the handler a second time.
    func testDeadlineDuringDecryptionDeliversOnceWithTheGenericBestAttempt() throws {
        let entered = DispatchSemaphore(value: 0)
        let release = DispatchSemaphore(value: 0)
        let finished = expectation(description: "start returned")
        let delivered = Delivered()
        let service = delivery(userInfo: ["encrypted": "x"], delivered: delivered, decrypt: { _ in
            entered.signal()
            release.wait()
            return try WakePayload(json: Data(Fixture.wakeJSON(["hubId": "h", "type": "message"]).utf8))
        })

        DispatchQueue.global().async { service.start(); finished.fulfill() }
        XCTAssertEqual(entered.wait(timeout: .now() + 5), .success)

        service.timeWillExpire() // the system's deadline, while decrypt is blocked
        XCTAssertEqual(delivered.count, 1)
        XCTAssertEqual(try XCTUnwrap(delivered.only).body, genericBody)

        release.signal()
        wait(for: [finished], timeout: 5)
        XCTAssertEqual(delivered.count, 1, "the late decryption must not complete a second time")
        XCTAssertEqual(service.deliveryCount, 1)
    }

    func testDeadlineAfterDecryptionStillDeliversTheReadyTypeSpecificContentOnce() throws {
        let delivered = Delivered()
        let service = delivery(userInfo: ["encrypted": "x"], delivered: delivered, decrypt: { _ in
            try WakePayload(json: Data(Fixture.wakeJSON(["hubId": "h", "type": "assignment"]).utf8))
        })
        service.start()
        service.timeWillExpire()
        XCTAssertEqual(delivered.count, 1)
        XCTAssertEqual(try XCTUnwrap(delivered.only).body, NSLocalizedString("notification_new_assignment", comment: ""))
    }
}

private final class LockedBox<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Value
    init(_ value: Value) { stored = value }
    var value: Value { lock.lock(); defer { lock.unlock() }; return stored }
    func mutate(_ change: (inout Value) -> Void) { lock.lock(); change(&stored); lock.unlock() }
}

// MARK: - Keychain: location, accessibility, migration

final class WakeKeyStoreTests: XCTestCase {

    private var services: [String] = []

    override func tearDown() {
        // Remove every item this test created, in every group it touched.
        for service in services {
            for group in [nil, WakeKeychain.groupPrefix().map { $0 + WakeKeychain.sharedGroupSuffix },
                          WakeKeychain.groupPrefix().map { $0 + WakeKeychain.appGroupSuffix }] {
                var query: [String: Any] = [
                    kSecClass as String: kSecClassGenericPassword,
                    kSecAttrService as String: service,
                    kSecAttrSynchronizable as String: kSecAttrSynchronizableAny,
                ]
                if let group { query[kSecAttrAccessGroup as String] = group }
                SecItemDelete(query as CFDictionary)
            }
        }
        services = []
        super.tearDown()
    }

    private func uniqueService() -> String {
        let service = "org.llamenos.hotline.wake.test.\(UUID().uuidString)"
        services.append(service)
        return service
    }

    private func attributes(service: String, group: String?) -> [String: Any]? {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: WakeKeychain.account,
            kSecAttrSynchronizable as String: kSecAttrSynchronizableAny,
            kSecReturnAttributes as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        if let group { query[kSecAttrAccessGroup as String] = group }
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess else { return nil }
        return result as? [String: Any]
    }

    /// Plant a key the way a pre-extension build stored it: the app's own group,
    /// `WhenUnlocked…ThisDeviceOnly`.
    private func plantLegacyKey(_ hex: String, service: String, group: String?) {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: WakeKeychain.account,
            kSecValueData as String: Data(hex.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            kSecAttrSynchronizable as String: kCFBooleanFalse!,
        ]
        if let group { query[kSecAttrAccessGroup as String] = group }
        XCTAssertEqual(SecItemAdd(query as CFDictionary, nil), errSecSuccess)
    }

    func testStoredKeyIsAfterFirstUnlockThisDeviceOnlyAndNotSynchronizable() throws {
        let service = uniqueService()
        let store = WakeKeyStore(service: service, accessGroup: nil)
        try store.writeKey("ab12")

        let attrs = try XCTUnwrap(attributes(service: service, group: nil))
        XCTAssertEqual(attrs[kSecAttrAccessible as String] as? String,
                       kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
        XCTAssertEqual(attrs[kSecAttrSynchronizable as String] as? Bool ?? false, false)
        XCTAssertEqual(try store.readKey(), Data("ab12".utf8))
    }

    func testMissingKeyReadsAsMissing() {
        let store = WakeKeyStore(service: uniqueService(), accessGroup: nil)
        XCTAssertThrowsError(try store.readKey()) { XCTAssertEqual($0 as? WakeKeyReadError, .missing) }
    }

    func testDeleteRemovesTheKey() throws {
        let store = WakeKeyStore(service: uniqueService(), accessGroup: nil)
        try store.writeKey("ab12")
        store.deleteKey()
        XCTAssertThrowsError(try store.readKey()) { XCTAssertEqual($0 as? WakeKeyReadError, .missing) }
    }

    /// The app and the extension are built with a team prefix in their Info.plist; the
    /// shared store is derived from it and from nothing else.
    func testSharedStoreIsDerivedFromTheBundlesPrefix() throws {
        let prefix = try XCTUnwrap(WakeKeychain.groupPrefix(), "Info.plist carries no LlamenosKeychainGroupPrefix")
        let store = try XCTUnwrap(WakeKeyStore.shared())
        XCTAssertEqual(store.accessGroup, prefix + "org.llamenos.hotline.wake")
        XCTAssertEqual(store.legacyAccessGroup, prefix + "org.llamenos.hotline")
        XCTAssertNotEqual(store.accessGroup, store.legacyAccessGroup)
    }

    func testAnUnexpandedOrAbsentPrefixYieldsNoSharedStore() {
        XCTAssertNil(WakeKeychain.groupPrefix(bundle: Bundle(for: WakeKeyStoreTests.self)),
                     "a bundle without the key has no group")
        // With no group the decryptor fails as "key unavailable"; it never reads elsewhere.
        let decryptor = WakePayloadDecryptor.standard(bundle: Bundle(for: WakeKeyStoreTests.self))
        XCTAssertThrowsError(try decryptor.decrypt(encrypted: #"{"enc":"00","ct":"00"}"#)) {
            XCTAssertEqual($0 as? WakePayloadError, .keyUnavailable(.missing))
        }
    }

    /// An already-registered wake key survives the move to the shared group UNCHANGED —
    /// same bytes, so the same public key — gains the new accessibility, and is gone from
    /// the legacy location.
    func testMigrationMovesTheSameKeyWithoutRotation() throws {
        let service = uniqueService()
        let prefix = try XCTUnwrap(WakeKeychain.groupPrefix())
        let legacy = prefix + WakeKeychain.appGroupSuffix
        let shared = prefix + WakeKeychain.sharedGroupSuffix
        let key = try Fixture.wakeKey()
        plantLegacyKey(key.secret, service: service, group: legacy)

        let store = WakeKeyStore(service: service, accessGroup: shared, legacyAccessGroup: legacy)
        XCTAssertTrue(try store.migrateLegacyKeyIfNeeded())

        XCTAssertEqual(try store.readKey(), Data(key.secret.utf8), "the key was rotated")
        XCTAssertEqual(try getPublicKey(secretKeyHex: String(decoding: try store.readKey(), as: UTF8.self)), key.pub,
                       "the registered wake public key no longer matches")
        let attrs = try XCTUnwrap(attributes(service: service, group: shared))
        XCTAssertEqual(attrs[kSecAttrAccessible as String] as? String,
                       kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
        XCTAssertNil(attributes(service: service, group: legacy), "the legacy copy must be removed")

        // Idempotent: nothing left to move.
        XCTAssertFalse(try store.migrateLegacyKeyIfNeeded())
        XCTAssertEqual(try store.readKey(), Data(key.secret.utf8))
    }

    func testMigrationNeverOverwritesAnExistingSharedKey() throws {
        let service = uniqueService()
        let prefix = try XCTUnwrap(WakeKeychain.groupPrefix())
        let legacy = prefix + WakeKeychain.appGroupSuffix
        let shared = prefix + WakeKeychain.sharedGroupSuffix
        let store = WakeKeyStore(service: service, accessGroup: shared, legacyAccessGroup: legacy)
        try store.writeKey("aaaa")
        plantLegacyKey("bbbb", service: service, group: legacy)

        XCTAssertTrue(try store.migrateLegacyKeyIfNeeded())
        XCTAssertEqual(try store.readKey(), Data("aaaa".utf8), "the shared key must win")
        XCTAssertNil(attributes(service: service, group: legacy))
    }

    func testMigrationWithNothingToMoveIsANoOp() throws {
        let prefix = try XCTUnwrap(WakeKeychain.groupPrefix())
        let store = WakeKeyStore(service: uniqueService(),
                                 accessGroup: prefix + WakeKeychain.sharedGroupSuffix,
                                 legacyAccessGroup: prefix + WakeKeychain.appGroupSuffix)
        XCTAssertFalse(try store.migrateLegacyKeyIfNeeded())
    }
}

// MARK: - What the extension is allowed to reach

final class NotificationServiceBoundaryTests: XCTestCase {

    private let iosRoot: URL = {
        // …/apps/ios/Tests/Unit/NotificationServiceTests.swift → …/apps/ios
        URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    }()

    private func plist(_ relative: String) throws -> [String: Any] {
        let data = try Data(contentsOf: iosRoot.appendingPathComponent(relative))
        return try XCTUnwrap(try PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any])
    }

    private func groups(_ relative: String) throws -> [String] {
        try XCTUnwrap(plist(relative)["keychain-access-groups"] as? [String], relative)
    }

    /// The extension is entitled to the wake group ONLY. The app's own group holds the
    /// PIN-protected identity/device keys; listing it would hand them to the extension.
    func testExtensionIsEntitledToTheWakeGroupAndNothingElse() throws {
        XCTAssertEqual(try groups("NotificationService/NotificationService.entitlements"),
                       ["$(AppIdentifierPrefix)org.llamenos.hotline.wake"])
    }

    /// The app lists its own group FIRST (items stored with no explicit group land in the
    /// first one, so every existing item keeps its place) and the wake group second.
    func testAppEntitlementsListItsOwnGroupFirstThenTheWakeGroup() throws {
        for file in ["Sources/App/Llamenos.Debug.entitlements", "Sources/App/Llamenos.Release.entitlements"] {
            XCTAssertEqual(try groups(file), [
                "$(AppIdentifierPrefix)org.llamenos.hotline",
                "$(AppIdentifierPrefix)org.llamenos.hotline.wake",
            ], file)
        }
    }

    func testExtensionHasNoPushOrOtherCapabilities() throws {
        let keys = Set(try plist("NotificationService/NotificationService.entitlements").keys)
        XCTAssertEqual(keys, ["keychain-access-groups"])
    }

    /// The extension compiles the decryptor, the content and the bindings — not the services
    /// that can reach the device identity keys.
    func testExtensionTargetDoesNotCompileTheAppsKeyServices() throws {
        let project = try String(contentsOf: iosRoot.appendingPathComponent("project.yml"), encoding: .utf8)
        let start = try XCTUnwrap(project.range(of: "\n  NotificationService:\n"))
        let end = try XCTUnwrap(project.range(of: "\n  # ─── Unit Tests", range: start.upperBound..<project.endIndex))
        let target = String(project[start.upperBound..<end.lowerBound])
        for forbidden in ["CryptoService", "KeychainService", "WakeKeyService", "DeviceIdentityService",
                          "AuthService", "Sources/Views", "Sources/ViewModels", "- path: Sources\n"] {
            XCTAssertFalse(target.contains(forbidden), "the extension target must not include \(forbidden)")
        }
        XCTAssertTrue(target.contains("Sources/Services/WakePayloadDecryptor.swift"))
        XCTAssertTrue(target.contains("Sources/Services/PushNotificationContent.swift"))
    }

    func testExtensionSourcesNeverNameTheDeviceKeyAPIs() throws {
        for file in ["NotificationService/NotificationService.swift",
                     "Sources/Services/WakePayloadDecryptor.swift",
                     "Sources/Services/PushNotificationContent.swift"] {
            let source = try String(contentsOf: iosRoot.appendingPathComponent(file), encoding: .utf8)
            for forbidden in ["mobileShapeOpen(", "mobileUnlock", "mobileGetDeviceState", "mobileOpenSealedContent",
                              "KeychainService", "CryptoService", "previewText"] {
                // Comments may mention them; code may not.
                let code = source.split(separator: "\n").filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
                XCTAssertFalse(code.contains { $0.contains(forbidden) }, "\(file) uses \(forbidden)")
            }
        }
    }

    /// The embedded extension, as built: present in PlugIns, the right point and class, the
    /// same keychain prefix as the app, and its own bundle id.
    func testAppEmbedsTheExtensionWithMatchingGroupPrefix() throws {
        let plugIns = try XCTUnwrap(Bundle.main.builtInPlugInsURL, "the app has no PlugIns directory")
        let appex = plugIns.appendingPathComponent("NotificationService.appex")
        let bundle = try XCTUnwrap(Bundle(url: appex), "NotificationService.appex is not embedded")

        XCTAssertEqual(bundle.bundleIdentifier, "org.llamenos.hotline.NotificationService")
        let ext = try XCTUnwrap(bundle.object(forInfoDictionaryKey: "NSExtension") as? [String: Any])
        XCTAssertEqual(ext["NSExtensionPointIdentifier"] as? String, "com.apple.usernotifications.service")
        XCTAssertTrue((ext["NSExtensionPrincipalClass"] as? String ?? "").hasSuffix(".NotificationService"))
        XCTAssertEqual(bundle.object(forInfoDictionaryKey: WakeKeychain.groupPrefixInfoKey) as? String,
                       WakeKeychain.groupPrefix(), "the app and the extension must name the same group")
        XCTAssertEqual(bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
                       Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
                       "App Store Connect rejects an extension whose version differs from the app's")
        XCTAssertEqual(bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String,
                       Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String)
    }
}

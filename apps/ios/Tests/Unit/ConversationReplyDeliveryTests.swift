import Foundation
import XCTest
@testable import Llamenos

/// A hub whose authority chain verifies (#2963): the crate's own positive vector
/// (`packages/crypto/tests/fixtures/v2/hub-chain.json`), served as the server serves
/// it. Sealing hub content requires this device to have VERIFIED the hub's chain in
/// Rust (`ThreadKeysService` → `HubChainService.assertSealable`), so a reply can only
/// be sealed in a hub that has one.
private enum VerifiedHubFixture {
    static let vector: [String: Any] = {
        var dir = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { dir.deleteLastPathComponent() }   // Unit, Tests, ios, apps, <repo>
        let url = dir.appendingPathComponent("packages/crypto/tests/fixtures/v2/hub-chain.json")
        // swiftlint:disable:next force_try
        return try! JSONSerialization.jsonObject(with: try! Data(contentsOf: url)) as! [String: Any]
    }()
    static var hubId: String { vector["hub"] as! String }
    static var links: [Any] { vector["chain"] as! [Any] }

    /// The user chain whose genesis names `user` as its device key, as `GET /api/users/:pubkey/sigchain` serves it.
    static func userChain(_ user: String) -> [Any] {
        for chain in vector["userChains"] as! [[[String: Any]]] {
            guard let genesis = chain.first,
                  let payload = try? JSONSerialization.jsonObject(with: Data((genesis["payloadJson"] as! String).utf8)) as? [String: Any],
                  payload["devicePubkey"] as? String == user else { continue }
            return chain
        }
        return []
    }
}

/// A fake server that mirrors the worker's contract for `POST …/conversations/:id/messages`
/// (apps/worker/routes/conversations.ts): an external-channel send without
/// `plaintextForSending` is refused 422 and NOTHING is stored; a send with it is handed to
/// the (recorded) carrier and stored with the status the carrier answered.
private final class ReplyServerStubURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var _bodies: [[String: Any]] = []
    private static var _handedToCarrier: [String] = []
    private static var _stored: [[String: Any]] = []
    private static var _carrierOutcome = "sent"
    private static var _servesChain = true

    /// `servesChain: false` is a hub for which the server serves no authority chain.
    static func reset(
        carrierOutcome: String = "sent",
        servesChain: Bool = true
    ) {
        lock.lock(); defer { lock.unlock() }
        _bodies = []; _handedToCarrier = []; _stored = []; _carrierOutcome = carrierOutcome
        _servesChain = servesChain
    }
    /// Every POST body the client sent, decoded.
    static var postBodies: [[String: Any]] { lock.lock(); defer { lock.unlock() }; return _bodies }
    /// What the carrier behind the route was handed.
    static var handedToCarrier: [String] { lock.lock(); defer { lock.unlock() }; return _handedToCarrier }
    static var stored: [[String: Any]] { lock.lock(); defer { lock.unlock() }; return _stored }

    override class func canInit(with request: URLRequest) -> Bool {
        request.url?.host == "reply-delivery.test"
    }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    private func respond(_ status: Int, _ json: Any) {
        let data = (try? JSONSerialization.data(withJSONObject: json)) ?? Data()
        let response = HTTPURLResponse(
            url: request.url!, statusCode: status, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }

    private func bodyData() -> Data {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open(); defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let n = stream.read(&buffer, maxLength: buffer.count)
            if n <= 0 { break }
            data.append(buffer, count: n)
        }
        return data
    }

    override func startLoading() {
        let path = request.url?.path ?? ""
        let method = request.httpMethod ?? "GET"
        if path == "/api/hubs/\(VerifiedHubFixture.hubId)/chain" {
            Self.lock.lock(); let serves = Self._servesChain; Self.lock.unlock()
            return respond(200, ["links": serves ? VerifiedHubFixture.links : [], "hasMore": false])
        }
        if path.hasPrefix("/api/users/"), path.hasSuffix("/sigchain") {
            let user = path.split(separator: "/")[2]
            return respond(200, ["links": VerifiedHubFixture.userChain(String(user)).map(servedSigchainRecord)])
        }
        if method == "GET", path == "/api/hubs/\(VerifiedHubFixture.hubId)/conversations/conv-1" {
            return respond(200, [
                "id": "conv-1", "channelType": "sms", "contactIdentifierHash": "deadbeefdeadbeef",
                "assignedTo": String(repeating: "ab", count: 32), "status": "active",
                "createdAt": "2026-10-20T10:00:00.000Z", "updatedAt": "2026-10-20T10:00:00.000Z", "messageCount": 0,
            ])
        }
        guard path.hasSuffix("/messages") else { return respond(404, ["error": "Not Found"]) }

        if method == "GET" {
            Self.lock.lock(); let rows = Self._stored; Self.lock.unlock()
            return respond(200, ["messages": rows, "total": rows.count, "page": 1, "limit": 50])
        }

        let body = (try? JSONSerialization.jsonObject(with: bodyData())) as? [String: Any] ?? [:]
        Self.lock.lock(); Self._bodies.append(body); Self.lock.unlock()

        let plaintext = (body["plaintextForSending"] as? String) ?? ""
        guard !plaintext.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return respond(422, [
                "error": "plaintextForSending is required to send on an external channel",
                "code": "plaintext_for_sending_required",
            ])
        }
        Self.lock.lock()
        Self._handedToCarrier.append(plaintext)
        let sealed = body["sealed"] as? [String: Any] ?? [:]
        var row: [String: Any] = [
            "id": body["id"] as? String ?? "", "conversationId": "conv-1", "direction": "outbound",
            "cryptoFormat": 2, "encryptedContent": sealed["blob"] as? String ?? "",
            "readerEnvelopes": [Any](), "headers": sealed["headers"] ?? [Any](),
            "createdAt": "2026-10-20T10:06:00.000Z", "status": Self._carrierOutcome,
        ]
        if Self._carrierOutcome == "failed" { row["failureReason"] = "Provider error" }
        Self._stored.append(row)
        Self.lock.unlock()
        respond(201, row)
    }
    override func stopLoading() {}
}

/// A reply to an SMS / WhatsApp / Signal conversation must reach the carrier (#2500).
///
/// The server keeps no plaintext, so an outbound message carries the sealed copy for the
/// hub's readers AND the plaintext the carrier transmits. iOS sent only the first: the reply
/// was stored `pending` and handed to no provider while the volunteer believed they had
/// answered someone in crisis. These tests drive the real view model and a real
/// `CryptoService` against a fake server that refuses what the real one refuses.
/// The thread's keys as the view model sees them: the crate's seal and open are pinned by
/// the vector suites and `conversation-thread-keys.test.ts`; this records what the view
/// model asks of them, and opens what it sealed.
@MainActor
private final class RecordingThreadKeys: ConversationThreadKeys {
    var sealError: Error?
    /// Every reply is left to the server to seal, as `ThreadKeysService` does for a
    /// carrier-channel reply the keyring refused during a removal rotation (#3247).
    var serverSeals = false
    private(set) var sealed: [(hubId: String, conversationId: String, text: String)] = []
    private var texts: [String: String] = [:]

    static let tier = SealedTier(
        blob: "0002" + String(repeating: "ab", count: 32 + 12 + 512 + 16),
        headers: [SealedHeader(
            ct: String(repeating: "22", count: 48), enc: String(repeating: "11", count: 1120), epoch: 2,
            head: ChainHead(hash: String(repeating: "ef", count: 32), seq: 7),
            hk: 2, rid: String(repeating: "cd", count: 16), tier: 6
        )],
        tier: 6
    )

    func bringCurrent(hubId: String, conversation: AppConversation) async throws {}

    func open(hubId: String, conversationId: String, messages: [ConversationMessage]) async -> [String: ThreadOpenOutcome] {
        Dictionary(uniqueKeysWithValues: messages.map { ($0.id, texts[$0.id].map(ThreadOpenOutcome.opened) ?? .noKeyForThisDevice) })
    }

    func seal(hubId: String, conversation: AppConversation, text: String) async throws -> (id: String, sealed: SealedTier?) {
        if let sealError { throw sealError }
        sealed.append((hubId, conversation.id, text))
        let id = UUID().uuidString.lowercased()
        texts[id] = text
        return (id, serverSeals ? nil : Self.tier)
    }
}

@MainActor
final class ConversationReplyDeliveryTests: XCTestCase {

    /// `APIService.hubChain` is weak, as `AppState` owns the service; the test owns it here.
    private var hubChain: HubChainService?

    private var threadKeys = RecordingThreadKeys()

    /// `realThreadKeys` drives the production `ThreadKeysService` — the one that refuses
    /// to seal in a hub whose chain this device has not verified — instead of the recorder.
    private func makeViewModel(realThreadKeys: Bool = false) async throws -> ConversationsViewModel {
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ReplyServerStubURLProtocol.self]
        let crypto = CryptoService()
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: "12345678")
        let hubContext = HubContext()
        hubContext.setActiveHub(VerifiedHubFixture.hubId)
        let api = APIService(cryptoService: crypto, hubContext: hubContext, sessionConfiguration: configuration)
        try api.configure(hubURLString: "https://reply-delivery.test")
        // Wired as AppState wires it: sealing consults this device's verdict on the hub's chain.
        let keychain = KeychainService()
        keychain.delete(key: KeychainKey.hubChainAnchors)
        let chain = HubChainService(apiService: api, cryptoService: crypto, keychainService: keychain)
        api.hubChain = chain
        hubChain = chain
        threadKeys = RecordingThreadKeys()
        let vm = ConversationsViewModel(
            apiService: api,
            cryptoService: crypto,
            webSocketService: WebSocketService(cryptoService: crypto),
            hubContext: hubContext,
            threadKeys: realThreadKeys
                ? ThreadKeysService(apiService: api, cryptoService: crypto, hubChain: chain)
                : threadKeys
        )
        // Opens the thread as the screen does: the conversation, then its messages.
        await vm.loadThread(for: "conv-1")
        return vm
    }

    override func tearDown() {
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        KeychainService().delete(key: KeychainKey.hubChainAnchors)
        hubChain = nil
        super.tearDown()
    }

    func testAReplyCarriesTheSealedCopyAndThePlaintextAndTheCarrierIsHandedTheText() async throws {
        ReplyServerStubURLProtocol.reset()
        let vm = try await makeViewModel()
        vm.replyText = "We hear you. Help is on the way."

        await vm.sendReply()

        let sent = try XCTUnwrap(ReplyServerStubURLProtocol.postBodies.first, "no reply reached the server")
        let sealed = try XCTUnwrap(sent["sealed"] as? [String: Any], "the sealed copy is missing")
        XCTAssertFalse((sealed["blob"] as? String ?? "").isEmpty, "the sealed copy has no blob")
        XCTAssertFalse((sealed["headers"] as? [Any] ?? []).isEmpty, "the sealed copy has no header")
        XCTAssertFalse((sent["id"] as? String ?? "").isEmpty, "the sealed copy names no id for its AAD")
        XCTAssertEqual(sent["plaintextForSending"] as? String, "We hear you. Help is on the way.")
        // What the carrier behind the route received — not merely that a call was made.
        XCTAssertEqual(ReplyServerStubURLProtocol.handedToCarrier, ["We hear you. Help is on the way."])
        XCTAssertNil(vm.sendErrorMessage, "a delivered reply must not show a send error")
        XCTAssertEqual(vm.replyText, "")
    }

    func testAReplyTheCarrierRejectedIsShownAsFailedNotAsSent() async throws {
        ReplyServerStubURLProtocol.reset(carrierOutcome: "failed")
        let vm = try await makeViewModel()
        vm.replyText = "We hear you."

        await vm.sendReply()

        let row = try XCTUnwrap(vm.currentMessages.first, "the stored reply must be in the thread")
        guard case .readable(let message) = row else {
            return XCTFail("the sender's own reply must be readable on this device")
        }
        XCTAssertTrue(message.isOutbound)
        XCTAssertTrue(message.deliveryFailed, "the provider never took this reply; the thread must say so")
    }

    func testABlankReplyIsNeverSent() async throws {
        ReplyServerStubURLProtocol.reset()
        let vm = try await makeViewModel()
        vm.replyText = "   "   // blank: never leaves the device, so the server never has to refuse it

        await vm.sendReply()

        XCTAssertTrue(ReplyServerStubURLProtocol.postBodies.isEmpty, "a blank reply must not be sent")
        XCTAssertTrue(ReplyServerStubURLProtocol.stored.isEmpty)
    }

    /// #1035, #2961: the reply's readers are the thread's — sealed through its keys for
    /// the conversation on screen, under the id the body names — never a list this
    /// device assembles.
    func testAReplyIsSealedThroughTheThreadsKeysForTheConversationOnScreen() async throws {
        ReplyServerStubURLProtocol.reset()
        let vm = try await makeViewModel()
        vm.replyText = "We hear you."

        await vm.sendReply()

        XCTAssertEqual(threadKeys.sealed.map(\.conversationId), ["conv-1"])
        XCTAssertEqual(threadKeys.sealed.map(\.hubId), [VerifiedHubFixture.hubId])
        XCTAssertEqual(threadKeys.sealed.map(\.text), ["We hear you."])
        let sent = try XCTUnwrap(ReplyServerStubURLProtocol.postBodies.first)
        XCTAssertEqual((sent["sealed"] as? [String: Any])?["blob"] as? String, RecordingThreadKeys.tier.blob)
    }

    /// A reply the thread cannot seal is refused before anything is sent, and the
    /// volunteer's text stays on screen with the reason.
    func testAReplyTheThreadCannotSealIsNotSentAndIsKept() async throws {
        ReplyServerStubURLProtocol.reset()
        let vm = try await makeViewModel()
        threadKeys.sealError = HubChainService.ChainError.sealingStopped(hubId: VerifiedHubFixture.hubId)
        vm.replyText = "We hear you."

        await vm.sendReply()

        XCTAssertTrue(ReplyServerStubURLProtocol.postBodies.isEmpty, "a reply nobody could read must not be sent")
        XCTAssertEqual(vm.replyText, "We hear you.", "the text must stay in the field")
        XCTAssertNotNil(vm.sendErrorMessage)
    }

    /// #3247: while a reader group awaits a removal rotation the keyring refuses to seal
    /// for it, but a reply the carrier transmits in clear is not refused for that: it
    /// goes with only its plaintext, the server seals it, and the carrier is handed it.
    func testAReplyTheKeyringCannotSealDuringARotationStillReachesTheCarrier() async throws {
        ReplyServerStubURLProtocol.reset()
        let vm = try await makeViewModel()
        threadKeys.serverSeals = true
        vm.replyText = "We hear you."

        await vm.sendReply()

        let sent = try XCTUnwrap(ReplyServerStubURLProtocol.postBodies.first, "no reply reached the server")
        XCTAssertNil(sent["sealed"], "no sealed copy is sent when the server seals")
        XCTAssertFalse((sent["id"] as? String ?? "").isEmpty)
        XCTAssertEqual(sent["plaintextForSending"] as? String, "We hear you.")
        XCTAssertEqual(ReplyServerStubURLProtocol.handedToCarrier, ["We hear you."])
        XCTAssertNil(vm.sendErrorMessage)
        XCTAssertEqual(vm.replyText, "")
    }

    /// Only a `rotation_pending` refusal on a channel a carrier transmits hands the reply
    /// to the server; a `web` thread's text exists only in the app, so the refusal stands.
    func testOnlyARotationPendingRefusalOnACarrierChannelIsTheServersToSeal() {
        struct Refusal: Error, CustomStringConvertible { let description: String }
        let pending = Refusal(description: "v2 rejected (rotation_pending): group awaits rotation after a removal")
        for channel in ["sms", "whatsapp", "signal", "rcs"] {
            XCTAssertTrue(ThreadKeysService.serverSeals(channelType: channel, refusal: pending), channel)
        }
        XCTAssertFalse(ThreadKeysService.serverSeals(channelType: "web", refusal: pending))
        XCTAssertFalse(ThreadKeysService.serverSeals(channelType: "sms", refusal: Refusal(description: "v2 rejected (stale_epoch): no")))
        // A server behind this device after a restore (#3729): the same, carrier channels only.
        let behind = HubChainService.ChainError.serverBehind(hubId: "hub-1")
        XCTAssertTrue(ThreadKeysService.serverSeals(channelType: "sms", refusal: behind))
        XCTAssertFalse(ThreadKeysService.serverSeals(channelType: "web", refusal: behind))
        // A fork or a refused chain is never handed to the server.
        XCTAssertFalse(ThreadKeysService.serverSeals(channelType: "sms", refusal: HubChainService.ChainError.sealingStopped(hubId: "hub-1")))
        // A web thread's reply never carries its plaintext to the server.
        XCTAssertNil(SendMessageRequest.reply(id: "m", sealed: RecordingThreadKeys.tier, text: "hi", channelType: "web").plaintextForSending)
        XCTAssertEqual(SendMessageRequest.reply(id: "m", sealed: nil, text: "hi", channelType: "sms").plaintextForSending, "hi")
    }

    /// #2963: a hub whose authority chain this device has not verified gets no seal —
    /// the reply is not sent and stays on screen, never sealed to readers nobody checked.
    func testAReplyIsNotSealedInAHubWhoseChainIsUnverified() async throws {
        ReplyServerStubURLProtocol.reset(servesChain: false)
        let vm = try await makeViewModel(realThreadKeys: true)
        vm.replyText = "We hear you."

        await vm.sendReply()

        XCTAssertTrue(ReplyServerStubURLProtocol.postBodies.isEmpty, "a reply must not be sealed in an unverified hub")
        XCTAssertEqual(vm.replyText, "We hear you.", "the text must stay in the field")
        XCTAssertNotNil(vm.sendErrorMessage)
    }
}

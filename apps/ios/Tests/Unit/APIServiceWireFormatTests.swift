import Foundation
import XCTest
@testable import Llamenos

/// #1633 — the wire bytes, not the Swift model.
///
/// `APIService` used to set `.convertToSnakeCase` on the encoder shared by every
/// `body:` request. That strategy rewrites a type's own `CodingKeys` (and a
/// `Dictionary`'s keys), so `UpdateContactBody.hubID = "hubId"` shipped as `hub_id`
/// and `encryptedPII` as `encrypted_pii`. No input schema under
/// `packages/protocol/schemas/` declares a snake_case field, and none is `strict()`,
/// so the server *ignored* those keys instead of rejecting them: a required field
/// 400'd, an optional one was silently dropped.
///
/// Every iOS test that existed asserted against the Swift objects, which is exactly
/// why this survived. These tests assert the serialized bytes that leave the socket,
/// captured out of the real `APIService` request path — not out of a re-created
/// encoder, which would only prove the test's own configuration.
///
/// The bytes are also written to `apps/ios/Tests/Wire/ios-request-bodies.json`, which
/// `apps/worker/__tests__/unit/ios-wire-bodies.test.ts` round-trips through the real
/// Zod schemas. Neither side can drift: this test pins what iOS emits, that one pins
/// what the contract accepts, and the fixture is the single artefact between them.
final class APIServiceWireFormatTests: XCTestCase {

    // MARK: - Capture harness

    /// Captures the request bodies `APIService` actually puts on the wire.
    private final class CapturingURLProtocol: URLProtocol {
        private static let lock = NSLock()
        private static var bodies: [Data] = []

        static func reset() {
            lock.lock(); defer { lock.unlock() }
            bodies = []
        }

        static func captured() -> [Data] {
            lock.lock(); defer { lock.unlock() }
            return bodies
        }

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

        override func startLoading() {
            let body = request.httpBody ?? request.httpBodyStream.map(Self.readStream) ?? Data()
            Self.lock.lock()
            Self.bodies.append(body)
            Self.lock.unlock()

            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data("{}".utf8))
            client?.urlProtocolDidFinishLoading(self)
        }

        override func stopLoading() {}

        private static func readStream(_ stream: InputStream) -> Data {
            stream.open()
            defer { stream.close() }
            var data = Data()
            let size = 4096
            var buffer = [UInt8](repeating: 0, count: size)
            while stream.hasBytesAvailable {
                let read = stream.read(&buffer, maxLength: size)
                if read <= 0 { break }
                data.append(buffer, count: read)
            }
            return data
        }
    }

    private var api: APIService!

    /// This suite drives the **real** `APIService` request path, which is the whole point
    /// — a re-created encoder would only prove the test's own configuration. The cost is
    /// that it performs real `URLSession` work, and process-global network state is
    /// exactly what `WipeServiceTests` asserts on: `URLCache.shared`,
    /// `HTTPCookieStorage.shared`. A suite that merely tidied up after itself would stay
    /// one forgotten `tearDown` away from breaking a security assertion in another file,
    /// and the breakage would be order-dependent and therefore invisible locally.
    ///
    /// So the session is built to be *incapable* of reaching shared state:
    ///
    ///   - `.ephemeral` — in-memory only; its `urlCache` is a private instance and its
    ///     `httpCookieStorage` a private store, neither of them the `.shared` singleton
    ///     (`.default`'s `urlCache` IS `URLCache.shared`, which is the trap).
    ///   - `urlCache = nil` and `requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData`
    ///     — belt and braces: no cache object at all, so there is nothing to write to
    ///     even if a future change swapped the configuration back to `.default`.
    ///   - `httpCookieStorage = nil`, `httpShouldSetCookies = false`,
    ///     `httpCookieAcceptPolicy = .never` — same reasoning for
    ///     `testWipeAllClearsCookies`.
    ///   - the stub answers every response with `.notAllowed`, so nothing is cacheable.
    ///   - releasing the `APIService` invalidates its session (`APIService.deinit`). A
    ///     `URLSession` created with a delegate is retained by the system until
    ///     invalidated, so without that each test leaked a live session and its pinning
    ///     delegate for the rest of the process — which is also a real leak in the app,
    ///     and is why the fix is a `deinit` on `APIService` and not test-only API here.
    override func setUp() {
        super.setUp()
        CapturingURLProtocol.reset()
        api = APIService(
            cryptoService: CryptoService(),
            hubContext: HubContext(),
            sessionConfiguration: Self.isolatedConfiguration()
        )
        api.configure(baseURL: URL(string: "https://hub.example.org")!)
    }

    override func tearDown() {
        api = nil   // triggers APIService.deinit, which invalidates the session
        CapturingURLProtocol.reset()
        super.tearDown()
    }

    private static func isolatedConfiguration() -> URLSessionConfiguration {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [CapturingURLProtocol.self]
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        return config
    }

    /// Guards the isolation itself, so "cannot pollute" is asserted rather than intended.
    /// `.default` would fail this: its `urlCache` is `URLCache.shared` by identity.
    func testTheStubSessionCannotReachProcessGlobalNetworkState() {
        let config = Self.isolatedConfiguration()
        XCTAssertNil(config.urlCache, "a nil urlCache cannot store into URLCache.shared")
        XCTAssertNil(config.httpCookieStorage)
        XCTAssertFalse(config.httpShouldSetCookies)

        // And the baseline that makes the above non-obvious.
        XCTAssertTrue(
            URLSessionConfiguration.default.urlCache === URLCache.shared,
            "`.default` shares the global cache — that is why this suite must not use it"
        )
        XCTAssertFalse(
            URLSessionConfiguration.ephemeral.urlCache === URLCache.shared,
            "`.ephemeral` must not share the global cache"
        )
    }

    /// Send `body` through the production `APIService` path and return the bytes it sent.
    private func wireBytes(
        method: String = "POST",
        path: String = "/api/wire-probe",
        body: any Encodable
    ) async throws -> Data {
        CapturingURLProtocol.reset()
        let _: EmptyResponse = try await api.request(method: method, path: path, body: body)
        let captured = CapturingURLProtocol.captured()
        XCTAssertEqual(captured.count, 1, "expected exactly one captured request")
        return captured.first ?? Data()
    }

    /// Canonical JSON string (sorted keys) so comparisons do not depend on key order.
    private func canonical(_ data: Data) throws -> String {
        let object = try JSONSerialization.jsonObject(with: data)
        let bytes = try JSONSerialization.data(
            withJSONObject: object,
            options: [.sortedKeys, .withoutEscapingSlashes]
        )
        return String(decoding: bytes, as: UTF8.self)
    }

    /// Every JSON object key reachable from `data`, at any depth.
    private func allKeys(_ data: Data) throws -> Set<String> {
        var keys: Set<String> = []
        func walk(_ value: Any) {
            if let dict = value as? [String: Any] {
                for (key, child) in dict {
                    keys.insert(key)
                    walk(child)
                }
            } else if let array = value as? [Any] {
                array.forEach(walk)
            }
        }
        walk(try JSONSerialization.jsonObject(with: data))
        return keys
    }

    // MARK: - Fixture bodies
    //
    // One per at-risk call site. Values are fixed strings so the bytes are stable.

    private static let enc = String(repeating: "cd", count: 32)
    // A 48-byte key wrap, lowercase hex (spec D2); also long enough to stand in for content.
    private static let ct = String(repeating: "a1b2c3d4e5f60718293a4b5c6d7e8f90", count: 3)
    private static let pubkey = String(repeating: "ab", count: 32)

    private static let admin = SharedAdminEnvelope(ct: ct, enc: enc, pubkey: pubkey)

    /// `(fixtureId, body)` — mirrors the `cases[].id` in ios-request-bodies.json.
    private func fixtureBodies() -> [(String, any Encodable)] {
        [
            // POST /api/hubs/:hubId/shifts — createShiftBodySchema (#2206).
            ("createShift", CreateShiftBody(
                days: [1, 2],
                encryptedName: "Nights",
                endTime: "06:00",
                id: "55555555-5555-4555-8555-555555555555",
                ringGroupID: nil,
                startTime: "22:00",
                userPubkeys: [String(repeating: "ab", count: 32)]
            )),
            // PATCH /api/hubs/:hubId/shifts/:id — updateShiftBodySchema, every field optional:
            // snake_cased, the rename, hours and roster were dropped and the write still succeeded.
            ("updateShift", UpdateShiftBody(
                addUserPubkeys: [String(repeating: "ab", count: 32)],
                days: [1, 2],
                encryptedName: "Nights",
                endTime: "06:00",
                removeUserPubkeys: [String(repeating: "cd", count: 32)],
                ringGroupID: nil,
                startTime: "22:00"
            )),

            // POST /api/hubs/:hubId/shifts/requests — createShiftJoinRequestBodySchema.
            ("createShiftJoinRequest", CreateShiftJoinRequestBody(
                shiftID: "44444444-4444-4444-8444-444444444444",
                type: .leave
            )),

            // PATCH /api/auth/me/availability — availabilityBodySchema (start or end a break).
            ("updateAvailability", AvailabilityBody(onBreak: true)),

            // POST /api/notes — createNoteBodySchema. authorEnvelope and adminEnvelopes
            // are `.optional()`: snake_cased, they were dropped rather than rejected.
            ("createNote", CreateNoteBody(
                adminEnvelopes: [Self.admin],
                authorEnvelope: SharedAuthorEnvelope(ct: Self.ct, enc: Self.enc),
                callID: "11111111-1111-4111-8111-111111111111",
                caseID: nil,
                contactHash: nil,
                conversationID: nil,
                encryptedContent: Self.ct,
                interactionTypeHash: nil
            )),

            // POST /api/conversations/:id/messages — sendMessageBodySchema. The id, the
            // sealed `message` tier and `plaintextForSending` are all `.optional()` here,
            // which is exactly why a drop of any of them is invisible to the validator
            // (#2500). The tier is the thread's (#2961, wire §2.7): shape only, never opened.
            ("sendMessage", SendMessageRequest(
                id: "44444444-4444-4444-8444-444444444444",
                sealed: SealedTier(
                    blob: "0002" + String(repeating: "ab", count: 12 + 512 + 16),
                    headers: [SealedHeader(
                        ct: String(repeating: "22", count: 48),
                        enc: String(repeating: "11", count: 1120),
                        epoch: 2,
                        head: ChainHead(hash: String(repeating: "ef", count: 32), seq: 7),
                        hk: 2,
                        rid: String(repeating: "cd", count: 16),
                        tier: 6
                    )],
                    tier: 6
                ),
                plaintextForSending: "We hear you. Help is on the way."
            )),

            // POST /api/directory — createContactBodySchema. Generated type; `hubID`
            // carries an explicit `CodingKeys` case of "hubId" that the strategy
            // overrode to "hub_id".
            ("createContact", CreateContactBody(
                blindIndexes: ["nameToken": .string("f00dcafe")],
                encryptedPII: Self.ct,
                encryptedSummary: Self.ct,
                hubID: "22222222-2222-4222-8222-222222222222",
                identifierHashes: ["deadbeef"],
                nameHash: "cafed00d",
                piiEnvelopes: [Self.admin],
                summaryEnvelopes: [Self.admin],
                tagHashes: nil,
                trigramTokens: ["abc"]
            )),

            // PATCH /api/directory/:id — updateContactBodySchema is
            // createContactBodySchema.partial(): EVERY field optional. This is the
            // silent-loss case. Snake-cased, the whole body validated as `{}`,
            // `services.contacts.update(id, {})` wrote nothing, and iOS reported success.
            ("updateContact", UpdateContactBody(
                blindIndexes: ["nameToken": .string("f00dcafe")],
                encryptedPII: Self.ct,
                encryptedSummary: Self.ct,
                hubID: "22222222-2222-4222-8222-222222222222",
                identifierHashes: ["deadbeef"],
                nameHash: "cafed00d",
                piiEnvelopes: [Self.admin],
                summaryEnvelopes: [Self.admin],
                tagHashes: nil,
                trigramTokens: ["abc"]
            )),

            // POST /api/reports — createReportBodySchema. Used to need a hand-rolled
            // plain-encoder `rawBody:` detour; now goes through `body:` like everything else.
            ("createTypedReport", CreateReportBody(
                category: nil,
                encryptedContent: Self.ct,
                readerEnvelopes: [Self.admin],
                reportTypeID: "33333333-3333-4333-8333-333333333333",
                title: "Wire probe"
            )),

            // POST /api/reports/:id/assign — assignReportBodySchema requires `assignedTo`.
            ("assignReport", AssignReportBody(assignedTo: Self.pubkey)),

            // POST /api/records/convert-from-report — convertFromReportBodySchema needs the
            // report, the id of the case type the user picked, and the sealed summary.
            ("convertFromReport", ConvertFromReportBody(
                additionalFields: [:],
                encryptedSummary: Self.ct,
                entityTypeID: "44444444-4444-4444-8444-444444444444",
                reportID: "55555555-5555-4555-8555-555555555555",
                summaryEnvelopes: [Self.admin]
            )),

            // POST /api/records — createRecordBodySchema, strict. An event, filed under another.
            ("createRecord", CreateRecordBody(
                assignedTo: [Self.pubkey],
                blindIndexes: [:],
                contactLinks: nil,
                encryptedFields: nil,
                encryptedPII: nil,
                encryptedSummary: Self.ct,
                entityTypeID: "44444444-4444-4444-8444-444444444444",
                fieldEnvelopes: nil,
                parentRecordID: "55555555-5555-4555-8555-555555555555",
                piiEnvelopes: nil,
                summaryEnvelopes: [Self.admin]
            )),

            // PATCH /api/records/:id — updateRecordBodySchema is `.partial()` and strict.
            // A status change re-seals the summary; the server is told only that one
            // happened. Snake-cased, the body validated as `{}` and the change silently
            // did not happen, while the route still wrote a `recordUpdated` audit entry.
            ("updateRecord", UpdateRecordRequest(
                encryptedSummary: Self.ct,
                summaryEnvelopes: [Self.admin],
                statusChangeTypeHash: "aa11"
            )),

            // POST /api/devices/register — registerDeviceBodySchema. The body whose
            // breakage was observed end to end against a live server: the real client
            // sent {"device_id","push_token","wake_key_public","platform"} and the server
            // answered 400 "Provide pushToken … or x25519Pubkey …" because both of the
            // schema's `.refine()`s read keys that were no longer there.
            //
            // `pushToken` and `wakeKeyPublic` are `.optional()` on the object, so the
            // key-drop analysis alone puts this in the "silent" column — but the two
            // refines make them conditionally required, which is what turned it loud.
            // That is why it is here with `optionalKeys: []`: the refine, not the field
            // modifier, decides whether a dropped key 400s.
            //
            // The body is the generated `RegisterDeviceBody` (#2201) and carries both
            // identity keys. Before that it was a hand-written struct with neither, so
            // the one row that ever registered had `x25519_pubkey: ''` and the server had
            // nothing to seal to for an iOS user.
            ("registerDevice", RegisterDeviceBody(
                appVersion: nil,
                deviceModel: nil,
                deviceName: nil,
                ed25519Pubkey: Self.pubkey,
                osVersion: nil,
                platform: .ios,
                pushToken: Self.pubkey,
                wakeKeyPublic: Self.enc,
                x25519Pubkey: Self.enc
            )),

            // PATCH /api/settings/transcription — transcriptionSettingsSchema. Both
            // fields are `.optional()`, so a dropped key here is the silent kind.
            // Added with #1724: the screen used to send `{enabled,
            // allowVolunteerOptOut}` to `PUT`, which the server does not mount.
            ("patchTranscriptionSettings", TranscriptionSettings(
                allowUserOptOut: false,
                globalEnabled: true
            )),

            // PATCH /api/settings/spam — spamSettingsPatchSchema, all five optional
            // (the PATCH body has no defaults: #1643). `voiceCAPTCHAEnabled` carries
            // an explicit CodingKey of "voiceCaptchaEnabled", so this is also a
            // generated-CodingKeys case.
            ("patchSpamSettings", SpamSettingsPatch(
                blockDurationMinutes: 45,
                maxCallsPerMinute: 7,
                overLimitAction: .voicemail,
                rateLimitEnabled: true,
                voiceCAPTCHAEnabled: true
            )),

            // PATCH /api/settings/ivr-languages — ivrLanguagesSchema. The one
            // required body in this group, and the list is ordered: position
            // decides the caller's keypad digit.
            ("patchIvrLanguages", IvrLanguages(enabledLanguages: ["es", "en", "de"])),

            // POST /api/provider-setup/configure — configureProviderRequestSchema.
            // The telephony screen's write path. `credentials` is a nested
            // Dictionary, so compare it with createContact's blindIndexes: the
            // container key is converted, its contents are not.
            ("configureTelephonyProvider", ConfigureProviderRequest(
                credentials: ["accountSid": "AC" + String(repeating: "a", count: 32),
                              "authToken": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
                hubID: nil,
                phoneNumber: "+15550001111",
                phoneNumbers: nil,
                provider: .twilio
            )),

            // POST /api/hubs/:hubId/uploads/init — uploadInitBodySchema (#2462). The
            // report form's file field: `owner` is a discriminated union and the
            // envelopes nest generated types, so a wrong generated type here ships a
            // body the validator rejects. totalChunks/totalSize are required, the
            // envelopes optional.
            ("initUpload", UploadInitBody(
                encryptedMetadata: [EncryptedMetadataEntry(
                    ct: Self.ct, enc: Self.enc, encryptedContent: Self.ct, pubkey: Self.pubkey
                )],
                owner: FileOwner(conversationID: nil, kind: .entityField, caseRecordID: nil),
                recipientEnvelopes: [Self.admin],
                totalChunks: 1,
                totalSize: 1024
            )),

            // POST /api/recovery-group/user-envelope — a `[String: String]` body.
            // A key strategy rewrites Dictionary keys too, so untyped bodies were
            // affected as much as the generated structs.
            ("storeUserRecoveryEnvelope", [
                "hubId": "22222222-2222-4222-8222-222222222222",
                "envelope": Self.ct,
            ] as [String: String]),
        ]
    }

    // MARK: - The wire bytes carry camelCase, and no snake_case

    func testEveryAtRiskBodyShipsCamelCaseKeys() async throws {
        for (id, body) in fixtureBodies() {
            let data = try await wireBytes(body: body)
            let keys = try allKeys(data)
            let snake = keys.filter { $0.contains("_") }
            XCTAssertTrue(
                snake.isEmpty,
                "\(id): shipped snake_case keys \(snake.sorted()) — no input schema accepts them"
            )
        }
    }

    func testTheIssuesOwnExampleShipsBanIdNotBanUnderscoreId() async throws {
        let data = try await wireBytes(body: ["banId": "44444444-4444-4444-8444-444444444444"])
        let json = String(decoding: data, as: UTF8.self)
        XCTAssertTrue(json.contains("\"banId\""), "expected banId, got: \(json)")
        XCTAssertFalse(json.contains("ban_id"), "ban_id is a key promoteBanBodySchema does not declare")
    }

    func testEnvelopeAndCiphertextKeysSurviveEncoding() async throws {
        let note = try await wireBytes(body: CreateNoteBody(
            adminEnvelopes: [Self.admin],
            authorEnvelope: SharedAuthorEnvelope(ct: Self.ct, enc: Self.enc),
            callID: "11111111-1111-4111-8111-111111111111",
            caseID: nil,
            contactHash: nil,
            conversationID: nil,
            encryptedContent: Self.ct,
            interactionTypeHash: nil
        ))
        let noteKeys = try allKeys(note)
        for key in ["encryptedContent", "authorEnvelope", "adminEnvelopes", "callId"] {
            XCTAssertTrue(noteKeys.contains(key), "createNote lost \(key); keys were \(noteKeys.sorted())")
        }

        // A format-2 send (#2961, wire §2.7): the message id, its sealed `message`
        // tier (blob + thread-key headers) and the carrier's plaintext.
        let message = try await wireBytes(body: SendMessageRequest(
            id: "44444444-4444-4444-8444-444444444444",
            sealed: SealedTier(
                blob: "0002" + String(repeating: "ab", count: 12 + 512 + 16),
                headers: [SealedHeader(
                    ct: String(repeating: "22", count: 48),
                    enc: String(repeating: "11", count: 1120),
                    epoch: 2,
                    head: ChainHead(hash: String(repeating: "ef", count: 32), seq: 7),
                    hk: 2,
                    rid: String(repeating: "cd", count: 16),
                    tier: 6
                )],
                tier: 6
            ),
            plaintextForSending: "We hear you."
        ))
        let messageKeys = try allKeys(message)
        // `plaintextForSending` is what the carrier transmits: without it the server
        // refuses the send (#2500), and a snake_cased key is dropped by the validator.
        for key in ["id", "sealed", "blob", "headers", "plaintextForSending"] {
            XCTAssertTrue(messageKeys.contains(key), "sendMessage lost \(key); keys were \(messageKeys.sorted())")
        }
        // The format-1 shape is gone: a send carries no per-reader envelopes.
        for key in ["encryptedContent", "readerEnvelopes", "recipientEnvelopes"] {
            XCTAssertFalse(messageKeys.contains(key), "sendMessage still carries the format-1 key \(key)")
        }
    }

    func testGeneratedTypesOwnCodingKeysAreHonoured() async throws {
        // UpdateContactBody declares `case hubID = "hubId"`. A key strategy overrides
        // that; the absence of one is what makes the declared key authoritative.
        let data = try await wireBytes(method: "PATCH", body: UpdateContactBody(
            blindIndexes: nil, encryptedPII: Self.ct,
            encryptedSummary: Self.ct, hubID: "h1", identifierHashes: nil, nameHash: nil,
            piiEnvelopes: [Self.admin], summaryEnvelopes: nil,
            tagHashes: nil, trigramTokens: nil
        ))
        let keys = try allKeys(data)
        XCTAssertTrue(keys.contains("hubId"))
        XCTAssertTrue(keys.contains("encryptedPII"))
        XCTAssertTrue(keys.contains("piiEnvelopes"))
        XCTAssertFalse(keys.contains("hub_id"))
        XCTAssertFalse(keys.contains("encrypted_pii"))
    }

    func testUntypedDictionaryBodiesShipTheirKeysVerbatim() async throws {
        let data = try await wireBytes(body: ["hubId": "h1", "envelope": Self.ct])
        XCTAssertEqual(try allKeys(data), ["hubId", "envelope"])

        let nested = try await wireBytes(body: ["blindIndexes": ["nameToken": "f00dcafe"]])
        XCTAssertEqual(try allKeys(nested), ["blindIndexes", "nameToken"])
    }

    /// Pins *which* keys a key strategy reaches, because it is not what you would guess
    /// and the guess changes how bad #1633 was. Measured on Swift 6.4 / Foundation:
    ///
    ///   - a type's own `CodingKeys`                         → converted
    ///   - the keys of a TOP-LEVEL `Dictionary` body         → converted, but only
    ///     because `request(body:)` wraps the body in `AnyEncodable`. Hand Foundation a
    ///     `Dictionary` it can see statically (`encoder.encode(dict)`) and it skips them.
    ///   - the keys of a NESTED `Dictionary`                 → NOT converted
    ///
    /// The last one matters: `blindIndexes` and `NotePayload.fields` are nested
    /// dictionaries of caller-chosen names. Had those been rewritten, the rename would
    /// not have been a droppable unknown key — a `z.record` accepts any key — so an
    /// iOS-written blind index or custom field would have been stored under the wrong
    /// name and silently broken search and display. It did not happen.
    ///
    /// The middle one matters too: anyone who "simplifies" `AnyEncodable` out of the
    /// `body:` path changes the wire format of every untyped dictionary body.
    func testWhichKeysAKeyStrategyActuallyReaches() throws {
        let legacy = JSONEncoder()
        legacy.keyEncodingStrategy = .convertToSnakeCase

        struct Holder: Encodable {
            let blindIndexes: [String: String]
            let encryptedPII: String
        }
        let holder = try allKeys(legacy.encode(Holder(
            blindIndexes: ["nameToken": "f00dcafe"],
            encryptedPII: Self.ct
        )))
        XCTAssertTrue(holder.contains("blind_indexes"), "a declared CodingKey is converted")
        XCTAssertTrue(holder.contains("encrypted_pii"))
        XCTAssertTrue(holder.contains("nameToken"), "a nested Dictionary key is NOT converted")
        XCTAssertFalse(holder.contains("name_token"))

        let seenStatically = try allKeys(legacy.encode(["hubId": "h1"]))
        XCTAssertEqual(seenStatically, ["hubId"], "a statically-known Dictionary is skipped")

        let typeErased = try allKeys(legacy.encode(AnyEncodable(["hubId": "h1"] as [String: String])))
        XCTAssertEqual(typeErased, ["hub_id"], "…but the AnyEncodable path APIService uses is not")
    }

    // MARK: - The regression witness, and the shared fixture

    /// The re-injection check, kept in code rather than done once by hand: encode the
    /// same bodies with `.convertToSnakeCase` restored and assert the keys the server
    /// needs are gone. If someone puts the strategy back on the shared encoder,
    /// `testEveryAtRiskBodyShipsCamelCaseKeys` goes red and this test explains why.
    func testRestoringTheStrategyDestroysTheKeysTheSchemaNeeds() throws {
        let legacy = JSONEncoder()
        legacy.keyEncodingStrategy = .convertToSnakeCase

        let note = try legacy.encode(CreateNoteBody(
            adminEnvelopes: [Self.admin],
            authorEnvelope: SharedAuthorEnvelope(ct: Self.ct, enc: Self.enc),
            callID: "c1",
            caseID: nil,
            contactHash: nil,
            conversationID: nil,
            encryptedContent: Self.ct,
            interactionTypeHash: nil
        ))
        let noteKeys = try allKeys(note)
        XCTAssertTrue(noteKeys.contains("encrypted_content"))
        XCTAssertFalse(noteKeys.contains("encryptedContent"))
        XCTAssertFalse(noteKeys.contains("authorEnvelope"))
        XCTAssertFalse(noteKeys.contains("adminEnvelopes"))

        let contact = try legacy.encode(UpdateContactBody(
            blindIndexes: nil, encryptedPII: Self.ct,
            encryptedSummary: Self.ct, hubID: "h1", identifierHashes: nil, nameHash: nil,
            piiEnvelopes: [Self.admin], summaryEnvelopes: nil,
            tagHashes: nil, trigramTokens: nil
        ))
        let contactKeys = try allKeys(contact)
        // Every key of the all-optional update body is unrecognisable, so the body the
        // validator sees is `{}` — accepted, and nothing written.
        XCTAssertTrue(contactKeys.isDisjoint(with: [
            "hubId", "encryptedPII", "encryptedSummary", "piiEnvelopes",
        ]))
    }

    /// Asserts the committed fixture matches what iOS actually emits — both the
    /// current bytes and the historic snake_cased ones — because
    /// `apps/worker/__tests__/unit/ios-wire-bodies.test.ts` validates that fixture
    /// against the real Zod schemas and must therefore be validating real bytes.
    ///
    /// On a mismatch the observed bytes are PRINTED, between markers, rather than
    /// written to a file: a simulator-hosted test is sandboxed to an app container
    /// that is torn down with the run, so a path in a failure message is a path to
    /// something that no longer exists by the time anyone reads it.
    func testCommittedFixtureMatchesWhatWeActuallySend() async throws {
        let legacy = JSONEncoder()
        legacy.keyEncodingStrategy = .convertToSnakeCase

        var observed: [String: [String: Any]] = [:]
        for (id, body) in fixtureBodies() {
            let wire = try await wireBytes(body: body)
            let snake = try legacy.encode(AnyEncodable(body))
            observed[id] = [
                "wire": try JSONSerialization.jsonObject(with: wire),
                "legacySnakeCase": try JSONSerialization.jsonObject(with: snake),
            ]
        }

        let observedJSON = try JSONSerialization.data(
            withJSONObject: observed,
            options: [.sortedKeys, .prettyPrinted, .withoutEscapingSlashes]
        )

        guard let url = Self.fixtureURL else {
            throw XCTSkip("fixture not reachable from the test bundle; run from a source checkout")
        }
        let committed = try Data(contentsOf: url)
        let committedBodies = (try JSONSerialization.jsonObject(with: committed) as? [String: Any])?["bodies"]
        let committedJSON = try JSONSerialization.data(
            withJSONObject: committedBodies ?? [:],
            options: [.sortedKeys, .prettyPrinted, .withoutEscapingSlashes]
        )

        if committedJSON != observedJSON {
            print("---BEGIN OBSERVED ios-request-bodies.bodies---")
            print(String(decoding: observedJSON, as: UTF8.self))
            print("---END OBSERVED ios-request-bodies.bodies---")
            XCTFail("""
            apps/ios/Tests/Wire/ios-request-bodies.json is stale, so the Zod round-trip in \
            apps/worker/__tests__/unit/ios-wire-bodies.test.ts is validating bytes iOS no \
            longer sends. The observed "bodies" object is printed above between \
            ---BEGIN OBSERVED---/---END OBSERVED--- markers; copy it into the fixture.
            """)
        }
    }

    /// `apps/ios/Tests/Wire/ios-request-bodies.json`, found by walking up from this
    /// source file. `#filePath` is the only reliable anchor: the fixture is not a
    /// bundle resource, and the simulator's cwd is not the repo.
    private static var fixtureURL: URL? {
        var dir = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()   // Tests/Unit
            .deletingLastPathComponent()   // Tests
        let candidate = dir.appendingPathComponent("Wire/ios-request-bodies.json")
        if FileManager.default.fileExists(atPath: candidate.path) { return candidate }
        // Tolerate the file being moved up a level or two rather than silently passing.
        for _ in 0..<3 {
            dir = dir.deletingLastPathComponent()
            let alt = dir.appendingPathComponent("apps/ios/Tests/Wire/ios-request-bodies.json")
            if FileManager.default.fileExists(atPath: alt.path) { return alt }
        }
        return nil
    }
}

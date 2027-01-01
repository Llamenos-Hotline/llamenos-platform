import Foundation
import XCTest
@testable import Llamenos

/// A hub's settings are read and saved on that hub's routes, never on the deployment default
/// behind the unscoped ones (#4309), and a read or an action that failed is never shown as
/// there being nothing there (#4310).
@MainActor
final class AdminViewModelHubScopeTests: XCTestCase {

    private let server = SettingsServer()

    /// `APIService.hubChain` is weak, as `AppState` owns the service; the test owns it here.
    private var hubChain: HubChainService?

    override func tearDown() {
        MockURLProtocol.reset()
        if hubChain != nil { KeychainService().delete(key: KeychainKey.hubChainAnchors) }
        hubChain = nil
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        super.tearDown()
    }

    // MARK: - Two hubs and the default

    func testCallSettingsSavedInOneHubLeaveTheOtherAndTheDefault() async throws {
        let (viewModel, _) = try makeViewModel(hub: "hub-a")
        await viewModel.loadCallSettings()
        XCTAssertEqual(viewModel.queueTimeoutSeconds, 120)

        viewModel.queueTimeoutSeconds = 240
        await viewModel.saveCallSettings()

        XCTAssertNil(viewModel.errorMessage)
        XCTAssertEqual(server.number("/api/hubs/hub-a/settings/call", "queueTimeoutSeconds"), 240)
        XCTAssertEqual(server.number("/api/hubs/hub-b/settings/call", "queueTimeoutSeconds"), 150)
        XCTAssertEqual(server.number("/api/settings/call", "queueTimeoutSeconds"), 90)
    }

    func testSpamSettingsSavedInOneHubLeaveTheOtherAndTheDefault() async throws {
        let (viewModel, _) = try makeViewModel(hub: "hub-a")
        await viewModel.loadSpamSettings()
        XCTAssertEqual(viewModel.spamMaxCallsPerMinute, 5)

        viewModel.spamMaxCallsPerMinute = 9
        await viewModel.saveSpamSettings()

        XCTAssertNil(viewModel.errorMessage)
        XCTAssertEqual(server.number("/api/hubs/hub-a/settings/spam", "maxCallsPerMinute"), 9)
        XCTAssertEqual(server.number("/api/hubs/hub-b/settings/spam", "maxCallsPerMinute"), 7)
        XCTAssertEqual(server.number("/api/settings/spam", "maxCallsPerMinute"), 3)
    }

    func testIvrLanguagesSavedInOneHubLeaveTheOtherAndTheDefault() async throws {
        let (viewModel, _) = try makeViewModel(hub: "hub-a")
        await viewModel.loadIvrLanguages()
        XCTAssertEqual(viewModel.ivrEnabledLanguages, ["es"])

        viewModel.setIvrLanguage("fr", enabled: true)
        await viewModel.saveIvrLanguages()

        XCTAssertNil(viewModel.errorMessage)
        XCTAssertEqual(server.strings("/api/hubs/hub-a/settings/ivr-languages", "enabledLanguages"), ["es", "fr"])
        XCTAssertEqual(server.strings("/api/hubs/hub-b/settings/ivr-languages", "enabledLanguages"), ["de"])
        XCTAssertEqual(server.strings("/api/settings/ivr-languages", "enabledLanguages"), ["en"])
    }

    func testTheProviderSavedInOneHubLeavesTheOtherAndTheDefault() async throws {
        let (viewModel, _) = try makeViewModel(hub: "hub-a")
        await viewModel.loadTelephonySettings()
        XCTAssertEqual(viewModel.telephonyPhoneNumber, "+15550101")

        viewModel.telephonyPhoneNumber = "+15550199"
        viewModel.telephonyAuthToken = "token-new"
        await viewModel.saveTelephonySettings()

        XCTAssertNil(viewModel.errorMessage)
        XCTAssertEqual(server.string("/api/hubs/hub-a/settings/telephony-provider", "phoneNumber"), "+15550199")
        XCTAssertEqual(server.string("/api/hubs/hub-a/settings/telephony-provider", "accountSid"), "AC-hub")
        XCTAssertEqual(server.string("/api/hubs/hub-a/settings/telephony-provider", "authToken"), "token-new")
        XCTAssertEqual(server.string("/api/hubs/hub-b/settings/telephony-provider", "phoneNumber"), "+15550102")
        XCTAssertEqual(server.string("/api/settings/telephony-provider", "phoneNumber"), "+15550100")
        XCTAssertFalse(server.paths.contains { $0.hasPrefix("/api/settings/") || $0.hasPrefix("/api/provider-setup") })
    }

    /// A save replaces the whole credential set, so one this form cannot fill is never sent.
    func testAProviderTheFormCannotFillIsNeverSaved() async throws {
        let (viewModel, _) = try makeViewModel(hub: "hub-a")
        await viewModel.loadTelephonySettings()
        XCTAssertTrue(viewModel.canSaveTelephony)

        for provider in ProviderInfo.all.map(\.id) where provider != .twilio {
            viewModel.telephonyProvider = provider
            XCTAssertFalse(viewModel.canSaveTelephony, "\(provider)")
            await viewModel.saveTelephonySettings()
        }
        viewModel.telephonyProvider = .twilio
        viewModel.telephonyAuthToken = " "
        XCTAssertFalse(viewModel.canSaveTelephony)
        await viewModel.saveTelephonySettings()

        XCTAssertEqual(server.paths, ["/api/hubs/hub-a/settings/telephony-provider"], "only the read was sent")
        XCTAssertEqual(server.string("/api/hubs/hub-a/settings/telephony-provider", "authToken"), "token-hub")
    }

    // MARK: - A ban belongs to the hub its sheet was opened in

    /// The hub changes while the reason is being sealed: the ban is still sealed for, and sent
    /// to, the hub it was written in.
    func testABanIsSentToTheHubItsReasonWasSealedFor() async throws {
        let hub = VerifiedHubFixture.hubId
        let (viewModel, hubContext) = try makeViewModel(hub: hub, verified: true)
        viewModel.openAddBanSheet()
        viewModel.newBanPhone = "+15550123"
        viewModel.newBanReason = "Threats"
        server.onRequest { path in
            if path.hasSuffix("/readers") { hubContext.setActiveHub("hub-b") }
        }

        await viewModel.addBan()

        XCTAssertNil(viewModel.errorMessage)
        XCTAssertEqual(hubContext.activeHubId, "hub-b", "the hub changed while the reason was being sealed")
        XCTAssertEqual(server.bans.map(\.path), ["/api/hubs/\(hub)/bans"])
        XCTAssertNotNil(server.bans.first?.body["encryptedReason"])
        XCTAssertNil(viewModel.successMessage, "the other hub's ban is not announced in this one")
    }

    func testAHubChangeClosesTheBanSheetAndNothingIsSentFromIt() async throws {
        let (viewModel, hubContext) = try makeViewModel(hub: "hub-a")
        await viewModel.loadBans()
        viewModel.openAddBanSheet()
        viewModel.newBanPhone = "+15550123"
        viewModel.newBanReason = "Threats"

        hubContext.setActiveHub("hub-b")
        await viewModel.loadBans()

        XCTAssertFalse(viewModel.showAddBanSheet)
        XCTAssertEqual(viewModel.newBanPhone, "")
        XCTAssertEqual(viewModel.newBanReason, "")

        viewModel.newBanPhone = "+15550123"
        await viewModel.addBan()
        XCTAssertEqual(server.bans.map(\.path), [])
    }

    func testMembersAreListedFromTheBrowsedHub() async throws {
        let (viewModel, _) = try makeViewModel(hub: "hub-a")

        await viewModel.loadUsers()

        XCTAssertEqual(server.paths, ["/api/hubs/hub-a/identity/members"])
        XCTAssertEqual(viewModel.usersPhase, .empty)
    }

    // MARK: - A form belongs to the hub it was read from

    func testNothingIsSavedBeforeTheFormWasRead() async throws {
        let (viewModel, _) = try makeViewModel(hub: "hub-a")

        await viewModel.saveSpamSettings()

        XCTAssertEqual(server.paths, [])
        XCTAssertNotNil(viewModel.errorMessage)
    }

    func testAFormReadInOneHubIsNotSavedIntoAnother() async throws {
        let (viewModel, hubContext) = try makeViewModel(hub: "hub-a")
        await viewModel.loadCallSettings()

        hubContext.setActiveHub("hub-b")
        await viewModel.saveCallSettings()

        XCTAssertEqual(server.paths, ["/api/hubs/hub-a/settings/call"], "only the read was sent")
        XCTAssertNotNil(viewModel.errorMessage)
    }

    func testAnotherHubsValuesAreGoneEvenWhenItsReadFails() async throws {
        let (viewModel, hubContext) = try makeViewModel(hub: "hub-a")
        await viewModel.loadTelephonySettings()
        XCTAssertEqual(viewModel.telephonyLoad.formPhase, .content)

        server.refuse()
        hubContext.setActiveHub("hub-b")
        await viewModel.loadTelephonySettings()

        XCTAssertEqual(viewModel.telephonyPhoneNumber, "")
        XCTAssertEqual(viewModel.telephonyAccountSid, "")
        guard case .failed = viewModel.telephonyLoad.formPhase else {
            return XCTFail("a form that could not be read showed \(viewModel.telephonyLoad.formPhase)")
        }
    }

    // MARK: - Failed is not empty

    func testEveryListSaysAFailedReadRatherThanThatThereIsNothing() async throws {
        let (viewModel, _) = try makeViewModel(hub: "hub-a")
        server.refuse()

        await viewModel.loadUsers()
        await viewModel.loadBans()
        await viewModel.loadAuditLog()
        await viewModel.loadInvites()
        await viewModel.loadCustomFields()
        await viewModel.loadReportCategories()
        await viewModel.loadErasureRequests()
        await viewModel.loadPlatformBans()
        await viewModel.loadSystemHealth()

        let phases: [String: ListPhase] = [
            "users": viewModel.usersPhase,
            "bans": viewModel.bansPhase,
            "audit": viewModel.auditPhase,
            "invites": viewModel.invitesPhase,
            "custom fields": viewModel.fieldsPhase,
            "report categories": viewModel.categoriesPhase,
            "erasure": viewModel.erasurePhase,
            "platform bans": viewModel.platformBansPhase,
        ]
        for (name, phase) in phases {
            guard case .failed = phase else {
                XCTFail("\(name) showed \(phase) after a failed read")
                continue
            }
        }
        XCTAssertNotNil(viewModel.healthLoad.failure)
    }

    func testEverySettingsFormSaysAFailedReadAndOffersNothingToSave() async throws {
        let (viewModel, _) = try makeViewModel(hub: "hub-a")
        server.refuse()

        await viewModel.loadCallSettings()
        await viewModel.loadSpamSettings()
        await viewModel.loadIvrLanguages()
        await viewModel.loadTelephonySettings()
        await viewModel.loadTranscriptionSettings()

        for load in [
            viewModel.callSettingsLoad, viewModel.spamLoad, viewModel.ivrLoad,
            viewModel.telephonyLoad, viewModel.transcriptionLoad,
        ] {
            guard case .failed = load.formPhase else {
                XCTFail("a form showed \(load.formPhase) after a failed read")
                continue
            }
        }
    }

    // MARK: - A failed action is said

    func testAFailedRemovalIsStillSaidAfterTheListIsReadAgain() async throws {
        let (viewModel, _) = try makeViewModel(hub: "hub-a")
        await viewModel.loadBans()
        server.refuse(methods: ["DELETE"])

        await viewModel.removeBan(id: "ban-1", confirmed: .mintedForTesting(.ban, "ban-1"))
        await viewModel.loadBans()

        XCTAssertNotNil(viewModel.errorMessage)
    }

    func testARefusedCustomFieldSaveKeepsTheEditorAndTheList() async throws {
        let (viewModel, _) = try makeViewModel(hub: "hub-a")
        await viewModel.loadCustomFields()
        server.refuse(methods: ["PUT"])
        viewModel.showFieldEditor = true

        await viewModel.saveField(CustomFieldsBodyField(
            context: "call-notes", label: "New", name: "new", options: nil,
            order: 1, fieldRequired: false, type: .text, visibleToUsers: true
        ))

        XCTAssertTrue(viewModel.showFieldEditor, "the editor holds what was typed")
        XCTAssertEqual(viewModel.customFields.map(\.name), ["kept"])
        XCTAssertNotNil(viewModel.errorMessage)
    }

    func testFieldsThatCouldNotBeReadAreNeverOverwritten() async throws {
        let (viewModel, _) = try makeViewModel(hub: "hub-a")
        server.refuse(methods: ["GET"])

        await viewModel.saveField(CustomFieldsBodyField(
            context: "call-notes", label: "New", name: "new", options: nil,
            order: 0, fieldRequired: false, type: .text, visibleToUsers: true
        ))

        XCTAssertFalse(MockURLProtocol.capturedRequests.contains { $0.httpMethod == "PUT" })
        XCTAssertNotNil(viewModel.errorMessage)
    }

    // MARK: - Screen load

    func testAReadOvertakenByANewerOneWritesNothing() {
        var load = ScreenLoad()
        let first = load.begin(hubId: "hub-a").ticket
        let second = load.begin(hubId: "hub-b")

        XCTAssertTrue(second.hubChanged)
        XCTAssertFalse(load.finish(first, failure: nil))
        XCTAssertEqual(load.phase(isEmpty: true), .loading)
        XCTAssertTrue(load.finish(second.ticket, failure: nil))
        XCTAssertEqual(load.phase(isEmpty: true), .empty)
    }

    // MARK: - Helpers

    /// `verified` gives the device keys and the chain of ``VerifiedHubFixture``'s hub, without
    /// which nothing is sealed.
    private func makeViewModel(hub: String, verified: Bool = false) throws -> (AdminViewModel, HubContext) {
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        MockURLProtocol.reset()
        MockURLProtocol.requestHandler = { [server] request in
            server.answer(request, body: MockURLProtocol.capturedBodies.last)
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let hubContext = HubContext()
        hubContext.setActiveHub(hub)
        let cryptoService = CryptoService()
        let apiService = APIService(
            cryptoService: cryptoService,
            hubContext: hubContext,
            sessionConfiguration: config
        )
        try apiService.configure(hubURLString: "https://hub-scope.test")
        if verified {
            _ = try cryptoService.generateDeviceKeys(deviceId: UUID().uuidString, pin: "12345678")
            server.setAdminReader(try XCTUnwrap(cryptoService.encryptionPubkeyHex))
            let keychain = KeychainService()
            keychain.delete(key: KeychainKey.hubChainAnchors)
            let chain = HubChainService(apiService: apiService, cryptoService: cryptoService, keychainService: keychain)
            apiService.hubChain = chain
            hubChain = chain
        }
        return (AdminViewModel(apiService: apiService, cryptoService: cryptoService), hubContext)
    }
}

// MARK: - SettingsServer

/// The settings routes of two hubs and of the deployment default, each holding its own
/// values, as `apps/worker/routes/settings.ts` mounts them.
private final class SettingsServer: @unchecked Sendable {
    private let lock = NSLock()
    private var documents: [String: [String: Any]] = [:]
    private var seen: [String] = []
    private var refused: Set<String> = []
    private var adminReader = ""
    private var postedBans: [(path: String, body: [String: Any])] = []
    private var observer: ((String) -> Void)?

    init() {
        let scopes: [(prefix: String, call: Int, spam: Int, language: String, number: String)] = [
            ("/api/settings", 90, 3, "en", "+15550100"),
            ("/api/hubs/hub-a/settings", 120, 5, "es", "+15550101"),
            ("/api/hubs/hub-b/settings", 150, 7, "de", "+15550102"),
        ]
        for scope in scopes {
            documents["\(scope.prefix)/call"] = ["queueTimeoutSeconds": scope.call, "voicemailMaxSeconds": 120]
            documents["\(scope.prefix)/spam"] = [
                "maxCallsPerMinute": scope.spam, "blockDurationMinutes": 30, "rateLimitEnabled": true,
                "voiceCaptchaEnabled": false, "overLimitAction": "reject",
            ]
            documents["\(scope.prefix)/ivr-languages"] = ["enabledLanguages": [scope.language]]
            documents["\(scope.prefix)/telephony-provider"] = [
                "type": "twilio", "phoneNumber": scope.number, "accountSid": "AC-hub", "authToken": "token-hub",
            ]
        }
    }

    var paths: [String] { lock.withLock { seen } }

    /// Every ban posted: where to, and its body.
    var bans: [(path: String, body: [String: Any])] { lock.withLock { postedBans } }

    /// Run `observer` with each request's path before it is answered.
    func onRequest(_ observer: @escaping (String) -> Void) { lock.withLock { self.observer = observer } }

    /// The one admin able to read what is sealed in any hub.
    func setAdminReader(_ pubkey: String) { lock.withLock { adminReader = pubkey } }

    /// Refuse these methods from now on, as the server refuses a caller without the permission.
    func refuse(methods: Set<String> = ["GET", "POST", "PATCH", "PUT", "DELETE"]) {
        lock.withLock { refused = methods }
    }

    func number(_ path: String, _ key: String) -> Int? { lock.withLock { documents[path]?[key] as? Int } }
    func string(_ path: String, _ key: String) -> String? { lock.withLock { documents[path]?[key] as? String } }
    func strings(_ path: String, _ key: String) -> [String]? { lock.withLock { documents[path]?[key] as? [String] } }

    func answer(_ request: URLRequest, body: Data?) -> (Int, Data) {
        lock.withLock { observer }?(request.url?.path ?? "")
        lock.lock()
        defer { lock.unlock() }
        let method = request.httpMethod ?? "GET"
        let path = request.url?.path ?? ""
        seen.append(path)
        if refused.contains(method) { return (403, Data(#"{"error":"Forbidden"}"#.utf8)) }

        let sent = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]

        if method == "POST", path.hasSuffix("/provider-setup/configure") {
            let target = path == "/api/provider-setup/configure"
                ? "/api/settings/telephony-provider"
                : path.replacingOccurrences(of: "/provider-setup/configure", with: "/settings/telephony-provider")
            // `ProviderSetupService.configure` replaces the whole stored set, never merging.
            var stored = sent["credentials"] as? [String: Any] ?? [:]
            stored["type"] = sent["provider"]
            stored["phoneNumber"] = sent["phoneNumber"]
            documents[target] = stored
            return (200, Data(#"{"ok":true}"#.utf8))
        }
        if path.hasSuffix("/bans"), method == "POST" {
            postedBans.append((path, sent))
            return (200, Data(#"{"ban":{}}"#.utf8))
        }
        if path.hasSuffix("/readers") { return json(["hubId": hub(of: path), "purpose": "admin", "recipients": [adminReader]]) }
        if path == "/api/hubs/\(VerifiedHubFixture.hubId)/chain" {
            return json(["links": VerifiedHubFixture.links, "hasMore": false])
        }
        if path.hasPrefix("/api/users/"), path.hasSuffix("/sigchain") {
            let links = VerifiedHubFixture.userChain(String(path.split(separator: "/")[2]))
            return json(["links": links.map(servedSigchainRecord)])
        }
        if path.hasSuffix("/identity/members") { return (200, Data(#"{"members":[]}"#.utf8)) }
        if path.hasSuffix("/bans"), method == "GET" {
            return (200, Data(#"{"bans":[],"reentries":[],"total":0}"#.utf8))
        }
        if path.hasSuffix("/settings/custom-fields"), method == "GET" {
            let field = #"{"id":"f1","name":"kept","label":"Kept","type":"text","required":false,"order":0,"# +
                #""context":"call-notes","visibleToUsers":true,"editableByUsers":true,"createdAt":"2026-01-01T00:00:00Z"}"#
            return (200, Data(#"{"fields":[\#(field)]}"#.utf8))
        }
        guard var document = documents[path] else { return (404, Data(#"{"error":"Not Found"}"#.utf8)) }
        if method == "PATCH" {
            document.merge(sent) { _, new in new }
            documents[path] = document
        }
        return json(document)
    }

    private func json(_ object: [String: Any]) -> (Int, Data) {
        (200, (try? JSONSerialization.data(withJSONObject: object)) ?? Data())
    }

    private func hub(of path: String) -> String { String(path.split(separator: "/")[2]) }
}

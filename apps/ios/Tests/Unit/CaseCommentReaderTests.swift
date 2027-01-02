import Foundation
import XCTest
@testable import Llamenos

/// Who can read a case comment written on iOS (#4325). A comment is working content: it is
/// sealed to the `fields` tier the server names for the record (its assignees, admins and
/// `editRoles` holders), plus this device and every admin of the record's hub, as Android
/// and desktop seal it. iOS sealed for the author and the admins only, so a colleague on the
/// same case could not open it.
///
/// "The comment was posted" passes with every reader missing, so these tests OPEN the posted
/// ciphertext as each member through the production reader, each member a real device.
@MainActor
final class CaseCommentReaderTests: XCTestCase {

    private static let pin = "12345678"

    /// `APIService.hubChain` is weak, as `AppState` owns the service; the test owns it here.
    private var hubChain: HubChainService?

    /// The members' devices. `author` is generated last, so it is the one loaded.
    private struct World {
        let firstAssignee: EncryptedDeviceKeys
        let secondAssignee: EncryptedDeviceKeys
        let summaryOnly: EncryptedDeviceKeys
        let admin: EncryptedDeviceKeys
        let author: EncryptedDeviceKeys
        let crypto: CryptoService
        let api: APIService
        let hubContext: HubContext

        func key(_ member: EncryptedDeviceKeys) -> String { member.state.encryptionPubkeyHex }

        var answers: CaseServer.Answers {
            var answers = CaseServer.Answers()
            answers.adminReaders = [key(admin)]
            answers.fields = [key(firstAssignee), key(secondAssignee)]
            answers.summary = [key(firstAssignee), key(secondAssignee), key(summaryOnly)]
            return answers
        }
    }

    override func setUp() {
        super.setUp()
        MockURLProtocol.reset()
        CryptoService().lock()
    }

    override func tearDown() {
        MockURLProtocol.reset()
        CryptoService().lock()
        KeychainService().delete(key: KeychainKey.hubChainAnchors)
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        hubChain = nil
        super.tearDown()
    }

    private func world(browsing: String = CaseServer.hubId) throws -> World {
        let crypto = CryptoService()
        func device() throws -> EncryptedDeviceKeys {
            try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: Self.pin)
        }
        let firstAssignee = try device()
        let secondAssignee = try device()
        let summaryOnly = try device()
        let admin = try device()
        let author = try device()

        UserDefaults.standard.removeObject(forKey: "activeHubId")
        let hubContext = HubContext()
        hubContext.setActiveHub(browsing)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MockURLProtocol.self]
        let api = APIService(cryptoService: crypto, hubContext: hubContext, sessionConfiguration: configuration)
        try api.configure(hubURLString: "https://case-comments.test")
        let keychain = KeychainService()
        keychain.delete(key: KeychainKey.hubChainAnchors)
        let chain = HubChainService(apiService: api, cryptoService: crypto, keychainService: keychain)
        api.hubChain = chain
        hubChain = chain
        return World(
            firstAssignee: firstAssignee, secondAssignee: secondAssignee, summaryOnly: summaryOnly,
            admin: admin, author: author, crypto: crypto, api: api, hubContext: hubContext
        )
    }

    private func postedComment() throws -> [String: Any] {
        let posts = MockURLProtocol.capturedRequests.filter { $0.httpMethod == "POST" }
        XCTAssertEqual(
            posts.map { $0.url?.path },
            ["/api/hubs/\(CaseServer.hubId)/records/\(CaseServer.recordId)/interactions"]
        )
        let body = try XCTUnwrap(MockURLProtocol.capturedBodies.first, "the comment was not posted")
        return try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? [String: Any])
    }

    private func envelopes(_ posted: [String: Any]) throws -> [RecipientEnvelope] {
        try XCTUnwrap(posted["contentEnvelopes"] as? [[String: String]]).map {
            RecipientEnvelope(ct: try XCTUnwrap($0["ct"]), enc: try XCTUnwrap($0["enc"]), pubkey: try XCTUnwrap($0["pubkey"]))
        }
    }

    /// Open the posted comment as `member`'s device, through the production reader.
    private func open(_ posted: [String: Any], as member: EncryptedDeviceKeys, _ w: World) throws -> String {
        _ = try w.crypto.unlockWithPin(data: member, pin: Self.pin)
        return try w.crypto.openCase(
            purpose: .comment,
            encryptedContent: try XCTUnwrap(posted["encryptedContent"] as? String),
            envelopes: try envelopes(posted)
        )
    }

    func testEveryAssigneeAndAdminCanReadTheComment() async throws {
        let w = try world()
        CaseServer.serve(w.answers)
        let viewModel = CaseManagementViewModel(apiService: w.api, cryptoService: w.crypto)

        let error = await viewModel.addComment(record: try CaseServer.record(), text: "handled, caller safe")

        XCTAssertNil(error)
        let posted = try postedComment()
        for (name, member) in [
            ("second assignee", w.secondAssignee), ("first assignee", w.firstAssignee),
            ("admin", w.admin), ("author", w.author),
        ] {
            XCTAssertEqual(try open(posted, as: member, w), "handled, caller safe", name)
        }
    }

    /// A comment is not the summary: a member who may only see that the case exists is not
    /// one of its readers.
    func testTheCommentIsSealedForTheFieldsTierOnly() async throws {
        let w = try world()
        CaseServer.serve(w.answers)
        let viewModel = CaseManagementViewModel(apiService: w.api, cryptoService: w.crypto)

        let error = await viewModel.addComment(record: try CaseServer.record(), text: "note")

        XCTAssertNil(error)
        let pubkeys = Set(try envelopes(try postedComment()).map(\.pubkey))
        XCTAssertEqual(pubkeys, Set([w.author, w.admin, w.firstAssignee, w.secondAssignee].map(w.key)))
    }

    /// `createInteractionBodySchema` takes camelCase, and the type is the one the other
    /// clients file comments under.
    func testTheCommentBodyIsWhatTheRouteAccepts() async throws {
        let w = try world()
        CaseServer.serve(w.answers)
        let viewModel = CaseManagementViewModel(apiService: w.api, cryptoService: w.crypto)

        _ = await viewModel.addComment(record: try CaseServer.record(), text: "note")

        let posted = try postedComment()
        XCTAssertEqual(posted["interactionType"] as? String, "comment")
        XCTAssertEqual(posted["interactionTypeHash"] as? String, "comment")
        XCTAssertNil(posted["interaction_type"])
    }

    /// The lookup is advice about who else may read: its failure costs the co-assignees,
    /// never the comment.
    func testAFailedReaderLookupStillSavesTheCommentForAuthorAndAdmins() async throws {
        let w = try world()
        var answers = w.answers
        answers.fields = nil
        CaseServer.serve(answers)
        let viewModel = CaseManagementViewModel(apiService: w.api, cryptoService: w.crypto)

        let error = await viewModel.addComment(record: try CaseServer.record(), text: "note")

        XCTAssertNil(error)
        XCTAssertEqual(
            Set(try envelopes(try postedComment()).map(\.pubkey)), Set([w.author, w.admin].map(w.key))
        )
    }

    /// A comment no admin could open is refused, never sealed to its author alone.
    func testAHubWithNoAdminReaderRefusesTheComment() async throws {
        let w = try world()
        var answers = w.answers
        answers.adminReaders = []
        CaseServer.serve(answers)
        let viewModel = CaseManagementViewModel(apiService: w.api, cryptoService: w.crypto)

        let error = await viewModel.addComment(record: try CaseServer.record(), text: "note")

        XCTAssertEqual(error, RecordReadersError.noAdminReader.errorDescription)
        XCTAssertTrue(MockURLProtocol.capturedRequests.allSatisfy { $0.httpMethod != "POST" })
    }

    func testARefusedCommentIsReported() async throws {
        let w = try world()
        var answers = w.answers
        answers.comment = 403
        CaseServer.serve(answers)
        let viewModel = CaseManagementViewModel(apiService: w.api, cryptoService: w.crypto)

        let error = await viewModel.addComment(record: try CaseServer.record(), text: "note")

        XCTAssertNotNil(error, "a comment that was not saved must say so")
    }

    /// A record opened from the all-hubs list belongs to another hub: its admins, its
    /// readers and its timeline are the ones asked, never the browsed hub's.
    func testACommentOnAnotherHubsRecordGoesToThatHub() async throws {
        let w = try world(browsing: "hub-being-browsed")
        CaseServer.serve(w.answers)
        let viewModel = CaseManagementViewModel(apiService: w.api, cryptoService: w.crypto)

        let error = await viewModel.addComment(record: try CaseServer.record(), text: "note")

        XCTAssertNil(error)
        _ = try postedComment()
        XCTAssertEqual(
            MockURLProtocol.capturedRequests.compactMap { $0.url?.path }.filter { $0.contains("hub-being-browsed") }, []
        )
    }
}

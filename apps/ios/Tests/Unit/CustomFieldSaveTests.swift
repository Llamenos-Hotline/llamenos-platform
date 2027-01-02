import Foundation
import XCTest
@testable import Llamenos

/// Saving the custom-field list keeps every field's id and settings (#4320).
/// `PUT /api/settings/custom-fields` replaces the whole list, so what this client
/// leaves out of a field is removed: it must send every setting, including the
/// ones its editor has no control for.
@MainActor
final class CustomFieldSaveTests: XCTestCase {

    /// Every setting a stored field can have, most of which the iOS editor never shows.
    private static let evidence: [String: Any] = [
        "id": "field-evidence", "name": "evidence", "label": "Evidence", "type": "file",
        "required": true, "visibleToUsers": true, "editableByUsers": false, "context": "conversation-notes",
        "maxFileSize": 5_000_000, "allowedMimeTypes": ["image/png"], "maxFiles": 3, "order": 0,
        "createdAt": "2026-01-01T00:00:00.000Z",
    ]
    private static let summary: [String: Any] = [
        "id": "field-summary", "name": "summary", "label": "Summary", "type": "text",
        "required": false, "validation": ["minLength": 3, "maxLength": 80], "visibleToUsers": true,
        "editableByUsers": false, "context": "call-notes", "options": [String](), "maxFiles": 1, "order": 1,
        "createdAt": "2026-01-01T00:00:00.000Z",
    ]

    private var stored: [[String: Any]] = []
    /// The screen's load is made under the browsed hub, so there is one.
    private let hubContext = HubContext()

    override func setUp() {
        super.setUp()
        stored = [Self.evidence, Self.summary]
        hubContext.setActiveHub("hub-a")
        MockURLProtocol.reset()
        // Every request is answered with the list as the server holds it: the
        // assertions read what was sent, not what came back.
        MockURLProtocol.requestHandler = { [unowned self] _ in
            let data = try? JSONSerialization.data(withJSONObject: ["fields": stored])
            return (200, data ?? Data())
        }
    }

    override func tearDown() {
        hubContext.clearActiveHub()
        MockURLProtocol.reset()
        super.tearDown()
    }

    private func makeViewModel() -> AdminViewModel {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let cryptoService = CryptoService()
        let apiService = APIService(
            cryptoService: cryptoService, hubContext: hubContext, sessionConfiguration: config
        )
        apiService.configure(baseURL: URL(string: "https://hub.example.test")!)
        return AdminViewModel(apiService: apiService, cryptoService: cryptoService)
    }

    /// The fields of the one PUT the view model made.
    private func sentFields(file: StaticString = #filePath, line: UInt = #line) throws -> [NSDictionary] {
        XCTAssertEqual(MockURLProtocol.capturedBodies.count, 1, "one save", file: file, line: line)
        let body = try XCTUnwrap(MockURLProtocol.capturedBodies.last, file: file, line: line)
        let object = try XCTUnwrap(
            JSONSerialization.jsonObject(with: body) as? [String: Any], file: file, line: line
        )
        return try XCTUnwrap(object["fields"] as? [NSDictionary], file: file, line: line)
    }

    /// A stored field as it should go back: everything but the server's `createdAt`.
    private func expected(_ field: [String: Any], _ changes: [String: Any] = [:]) -> NSDictionary {
        var out = field.merging(changes) { _, new in new }
        out.removeValue(forKey: "createdAt")
        return out as NSDictionary
    }

    func testChangingOneLabelSendsBothFieldsBackWhole() async throws {
        let viewModel = makeViewModel()
        await viewModel.loadCustomFields()
        let summary = try XCTUnwrap(viewModel.customFields.last)

        var change = CustomFieldEdit(summary)
        change.label = "Short summary"
        await viewModel.saveField(change, over: summary)

        XCTAssertNil(viewModel.errorMessage)
        var renamed = expected(Self.summary, ["label": "Short summary"]) as! [String: Any]
        // Options belong to a `select` field; a text field is sent without them.
        renamed.removeValue(forKey: "options")
        let sent = try sentFields()
        XCTAssertEqual(sent, [expected(Self.evidence), renamed as NSDictionary])
    }

    func testAnEditKeepsASettingChangedElsewhereSinceTheFieldWasOpened() async throws {
        let viewModel = makeViewModel()
        await viewModel.loadCustomFields()
        let opened = try XCTUnwrap(viewModel.customFields.last)

        // Another admin widens the length limit while this editor is open.
        var widened = Self.summary
        widened["validation"] = ["minLength": 3, "maxLength": 500]
        stored = [Self.evidence, widened]

        await viewModel.saveField(CustomFieldEdit(opened), over: opened)

        let sent = try XCTUnwrap(try sentFields().last)
        XCTAssertEqual(sent["validation"] as? NSDictionary, ["minLength": 3, "maxLength": 500])
    }

    func testDeletingAFieldSendsTheOthersBackWhole() async throws {
        let viewModel = makeViewModel()
        await viewModel.loadCustomFields()

        await viewModel.deleteField(
            id: "field-summary", confirmed: .mintedForTesting(.customField, "field-summary")
        )

        XCTAssertEqual(try sentFields(), [expected(Self.evidence)])
    }

    /// A new field has no id (the server mints it) and never takes an existing field's place,
    /// even when its label makes the same name: the server refuses the duplicate instead.
    func testANewFieldIsAppendedWithoutAnId() async throws {
        let viewModel = makeViewModel()
        await viewModel.loadCustomFields()

        var new = CustomFieldEdit()
        new.label = "Summary"
        await viewModel.saveField(new, over: nil)

        let sent = try sentFields()
        XCTAssertEqual(sent.count, 3)
        XCTAssertEqual(sent.last?["name"] as? String, "summary")
        XCTAssertNil(sent.last?["id"])
        XCTAssertEqual(sent.last?["editableByUsers"] as? Bool, true)
        XCTAssertEqual(sent.last?["context"] as? String, "call-notes")
    }
}

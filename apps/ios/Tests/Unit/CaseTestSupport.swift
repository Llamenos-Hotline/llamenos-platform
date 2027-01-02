import Foundation
import XCTest
@testable import Llamenos

/// A server for the case-detail screen: one hub whose authority chain verifies
/// (``VerifiedHubFixture``), and the record routes under it. Each route answers what the
/// test sets; a route left unset answers 404, so a request the test did not expect fails it.
enum CaseServer {
    static var hubId: String { VerifiedHubFixture.hubId }
    static let recordId = "rec-1"

    struct Answers {
        var adminReaders: [String] = []
        /// The `fields` and `summary` tiers; `nil` fails the lookup.
        var fields: [String]?
        var summary: [String] = []
        var interactions: (status: Int, body: String) = (200, emptyInteractions)
        var contacts: (status: Int, body: String) = (200, #"{"contacts":[]}"#)
        var evidence: (status: Int, body: String) = (200, #"{"evidence":[],"total":0,"page":1,"limit":100,"hasMore":false}"#)
        var comment: Int = 201
        var assign: Int = 200
    }

    static let emptyInteractions = #"{"interactions":[],"total":0,"page":1,"limit":100,"hasMore":false}"#

    static func serve(_ answers: Answers, onRequest: (@Sendable (URLRequest) -> Void)? = nil) {
        MockURLProtocol.requestHandler = { request in
            onRequest?(request)
            return respond(to: request, answers)
        }
    }

    private static func respond(to request: URLRequest, _ answers: Answers) -> (Int, Data) {
        let path = request.url?.path ?? ""
        let method = request.httpMethod ?? "GET"
        let record = "/api/hubs/\(hubId)/records/\(recordId)"
        func json(_ status: Int, _ object: Any) -> (Int, Data) {
            (status, (try? JSONSerialization.data(withJSONObject: object)) ?? Data())
        }
        func text(_ answer: (status: Int, body: String)) -> (Int, Data) { (answer.status, Data(answer.body.utf8)) }

        if path == "/api/hubs/\(hubId)/chain" {
            return json(200, ["links": VerifiedHubFixture.links, "hasMore": false])
        }
        if path.hasPrefix("/api/users/"), path.hasSuffix("/sigchain") {
            let user = String(path.split(separator: "/")[2])
            return json(200, ["links": VerifiedHubFixture.userChain(user).map(servedSigchainRecord)])
        }
        if path == "/api/hubs/\(hubId)/readers" {
            return json(200, ["hubId": hubId, "purpose": "admin", "recipients": answers.adminReaders])
        }
        if path == "\(record)/envelope-recipients" {
            guard let fields = answers.fields else { return json(500, ["error": "lookup failed"]) }
            return json(200, ["summary": answers.summary, "fields": fields, "pii": [String]()])
        }
        if path == "\(record)/interactions" {
            guard method == "POST" else { return text(answers.interactions) }
            return json(answers.comment, [
                "id": "int-1", "caseId": recordId, "interactionType": "comment", "interactionTypeHash": "comment",
                "authorPubkey": String(repeating: "ab", count: 32), "createdAt": "2026-03-15T10:00:00.000Z",
            ])
        }
        if path == "\(record)/contacts" { return text(answers.contacts) }
        if path == "\(record)/evidence" { return text(answers.evidence) }
        if path == "\(record)/assign" || path == "\(record)/unassign" {
            return json(answers.assign, ["error": "Forbidden"])
        }
        return json(404, ["error": "Not Found"])
    }

    /// A record of `hubId`, as `GET /api/hubs/:hubId/records` lists it.
    static func record(id: String = recordId, hubId: String = CaseServer.hubId, createdAt: String = "2026-03-15T10:00:00.000Z") throws -> SharedRecordListResponseRecord {
        let row: [String: Any] = [
            "id": id, "hubId": hubId, "entityTypeId": "et-1", "assignedTo": [String](),
            "blindIndexes": [String: String](), "contactCount": 0, "fileCount": 0, "interactionCount": 0,
            "reportCount": 0, "eventIds": [String](), "reportIds": [String](),
            "createdAt": createdAt, "updatedAt": createdAt, "createdBy": "creator",
            "encryptedSummary": "", "summaryEnvelopes": [Any](),
        ]
        return try JSONDecoder().decode(
            SharedRecordListResponseRecord.self, from: JSONSerialization.data(withJSONObject: row)
        )
    }
}

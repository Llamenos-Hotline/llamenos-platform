import Foundation
import XCTest
@testable import Llamenos

// MARK: - CallPreferenceStubURLProtocol

/// A server that answers only what `apps/worker/routes/auth.ts` and `routes/webrtc.ts` mount for
/// this screen: `GET /api/auth/me`, `GET /api/telephony/sip-status`, `PATCH /api/auth/me/profile`.
/// Anything else answers 404, as the real router does. Every request is recorded with its body.
private final class CallPreferenceStubURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var responses: [String: (status: Int, body: String)] = [:]
    private static var seen: [(request: String, body: String)] = []

    static func reset(responses: [String: (status: Int, body: String)]) {
        lock.lock(); defer { lock.unlock() }
        self.responses = responses
        seen = []
    }

    static func requests() -> [String] {
        lock.lock(); defer { lock.unlock() }
        return seen.map(\.request)
    }

    static func patchBodies() -> [String] {
        lock.lock(); defer { lock.unlock() }
        return seen.filter { $0.request.hasPrefix("PATCH") }.map(\.body)
    }

    override class func canInit(with request: URLRequest) -> Bool {
        request.url?.host == "callpref.test"
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let key = "\(request.httpMethod ?? "GET") \(request.url?.path ?? "")"
        let sent = request.httpBody ?? request.httpBodyStream.map(Self.readStream) ?? Data()
        Self.lock.lock()
        Self.seen.append((key, String(data: sent, encoding: .utf8) ?? ""))
        let reply = Self.responses[key] ?? (404, #"{"error":"Not Found"}"#)
        Self.lock.unlock()

        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: reply.status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(reply.body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    private static func readStream(_ stream: InputStream) -> Data {
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 1024)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count <= 0 { break }
            data.append(buffer, count: count)
        }
        return data
    }
}

// MARK: - CallPreferenceViewModelTests

/// #2193: a volunteer who installs only the mobile app is rung on the number an admin typed, cannot
/// see that number, and cannot choose to be rung in the app instead. The screen is only as honest
/// as this view model: what it shows is the server's record, and a change counts only once the
/// server has accepted it.
@MainActor
final class CallPreferenceViewModelTests: XCTestCase {
    private func meJSON(phone: String, preference: String) -> String {
        #"""
        {"pubkey":"aa","roles":["role-volunteer"],"permissions":[],"primaryRole":null,"name":"Sam",
         "phone":"\#(phone)","transcriptionEnabled":false,"spokenLanguages":["en"],"uiLanguage":"en",
         "profileCompleted":true,"onBreak":false,"callPreference":"\#(preference)",
         "webauthnRequired":false,"webauthnRegistered":false,"serverEventKeys":[],
         "eventKeyEpoch":20000,"eventKeyEpochDuration":86400}
        """#
    }

    private func makeAPI(
        phone: String = "+15551234567",
        preference: String = "phone",
        sipAvailable: Bool? = true,
        patch: (status: Int, body: String) = (200, #"{"ok":true}"#)
    ) throws -> APIService {
        var responses: [String: (status: Int, body: String)] = [
            "GET /api/auth/me": (200, meJSON(phone: phone, preference: preference)),
            "PATCH /api/auth/me/profile": patch,
        ]
        if let sipAvailable {
            responses["GET /api/telephony/sip-status"] = (200, #"{"available":\#(sipAvailable),"provider":"twilio"}"#)
        }
        CallPreferenceStubURLProtocol.reset(responses: responses)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [CallPreferenceStubURLProtocol.self]
        let api = APIService(
            cryptoService: CryptoService(),
            hubContext: HubContext(),
            sessionConfiguration: configuration
        )
        try api.configure(hubURLString: "https://callpref.test")
        return api
    }

    func testTheNumberTheOrganisationHoldsAndTheCurrentChoiceAreWhatTheServerSays() async throws {
        let viewModel = CallPreferenceViewModel(apiService: try makeAPI())

        await viewModel.load()

        XCTAssertFalse(viewModel.isLoading)
        XCTAssertFalse(viewModel.loadFailed)
        XCTAssertEqual(viewModel.phone, "+15551234567")
        XCTAssertEqual(viewModel.callPreference, .phone)
        XCTAssertTrue(viewModel.inAppAvailable)
    }

    func testChoosingInAppOnlySendsOnlyThePreferenceAndUpdatesOnceTheServerAccepts() async throws {
        let viewModel = CallPreferenceViewModel(apiService: try makeAPI())
        await viewModel.load()

        await viewModel.select(.browser)

        XCTAssertEqual(viewModel.callPreference, .browser)
        XCTAssertFalse(viewModel.saveFailed)
        let bodies = CallPreferenceStubURLProtocol.patchBodies()
        XCTAssertEqual(bodies.count, 1)
        let sent = try JSONSerialization.jsonObject(with: Data(bodies[0].utf8)) as? [String: Any]
        XCTAssertEqual(sent?.keys.sorted(), ["callPreference"], "A field left alone must not be on the wire")
        XCTAssertEqual(sent?["callPreference"] as? String, "browser")
    }

    func testARefusedChangeLeavesTheShownChoiceAsTheServerStillHasIt() async throws {
        let viewModel = CallPreferenceViewModel(
            apiService: try makeAPI(patch: (500, #"{"error":"boom"}"#))
        )
        await viewModel.load()

        await viewModel.select(.browser)

        XCTAssertEqual(viewModel.callPreference, .phone)
        XCTAssertTrue(viewModel.saveFailed)
        XCTAssertFalse(viewModel.isSaving)
    }

    func testRemovingTheNumberSendsAnEmptyPhoneAndShowsNoneHeld() async throws {
        let viewModel = CallPreferenceViewModel(apiService: try makeAPI())
        await viewModel.load()

        await viewModel.clearPhone()

        XCTAssertEqual(viewModel.phone, "")
        let sent = try JSONSerialization.jsonObject(
            with: Data(CallPreferenceStubURLProtocol.patchBodies()[0].utf8)
        ) as? [String: Any]
        XCTAssertEqual(sent?.keys.sorted(), ["phone"])
        XCTAssertEqual(sent?["phone"] as? String, "", "A cleared number must be sent as empty, not omitted")
    }

    func testCorrectingTheNumberSendsItTrimmed() async throws {
        let viewModel = CallPreferenceViewModel(apiService: try makeAPI())
        await viewModel.load()

        await viewModel.savePhone(" +15557654321 ")

        XCTAssertEqual(viewModel.phone, "+15557654321")
        let sent = try JSONSerialization.jsonObject(
            with: Data(CallPreferenceStubURLProtocol.patchBodies()[0].utf8)
        ) as? [String: Any]
        XCTAssertEqual(sent?["phone"] as? String, "+15557654321")
    }

    func testADeploymentThatCannotRingTheAppOffersNoInAppChoice() async throws {
        let viewModel = CallPreferenceViewModel(apiService: try makeAPI(sipAvailable: false))

        await viewModel.load()

        XCTAssertFalse(viewModel.inAppAvailable)
        XCTAssertEqual(viewModel.phone, "+15551234567", "The number is shown whether or not the app can be rung")
    }

    func testNotKnowingWhetherTheAppCanBeRungIsTreatedAsItCannot() async throws {
        let viewModel = CallPreferenceViewModel(apiService: try makeAPI(sipAvailable: nil))

        await viewModel.load()

        XCTAssertFalse(viewModel.inAppAvailable)
        XCTAssertFalse(viewModel.loadFailed)
    }

    func testPhoneOrBothWithNoNumberHeldRingsNobodyAndInAppOnlyDoesNot() async throws {
        let viewModel = CallPreferenceViewModel(apiService: try makeAPI(phone: "", preference: "both"))
        await viewModel.load()
        XCTAssertTrue(viewModel.phoneRingsNobody)

        viewModel.callPreference = .phone
        XCTAssertTrue(viewModel.phoneRingsNobody)

        viewModel.callPreference = .browser
        XCTAssertFalse(viewModel.phoneRingsNobody)
    }
}

import Foundation
import Testing
@testable import Llamenos

// MARK: - Mock Doubles

/// Closure-based mock conforming to HubAPIServiceProtocol.
/// APIService is final, so we use the narrow protocol for injection.
final class MockHubAPIService: HubAPIServiceProtocol {
    /// Stub for request<T> — set to a closure returning any Decodable for loadHubs/createHub tests.
    var requestStub: ((String, String) throws -> Any)?
    /// Every path passed to request<T>, in arrival order — used to assert hub-scoped routing.
    /// Assert on all of them: with concurrent requests "the last one" is a race winner.
    ///
    /// request<T> is called concurrently: NotesViewModel.loadNotes() issues its notes and
    /// custom-fields fetches with `async let`, and a nonisolated async method runs on the
    /// global executor, so two calls write this state at once. An unguarded `String?`
    /// assignment there is a data race — two writers both release the previous value, the
    /// string is freed while a test still holds a copy of it, and the test reads freed
    /// memory (HubScopedReloadTests failed on the merge queue that way, and a stress run
    /// of the same pattern dies with EXC_BAD_ACCESS inside swift_release). The lock makes
    /// the mock safe to share across those calls.
    private let pathLock = NSLock()
    private var _requestedPaths: [String] = []

    var requestedPaths: [String] { pathLock.withLock { _requestedPaths } }

    func resetRequestedPaths() { pathLock.withLock { _requestedPaths.removeAll() } }

    /// What each request sent: method, path and the JSON of its body. For asserting what reached the wire.
    struct RecordedRequest: Equatable {
        let method: String
        let path: String
        let body: String?
    }
    private var _requests: [RecordedRequest] = []
    var requests: [RecordedRequest] { pathLock.withLock { _requests } }

    private struct AnyEncodable: Encodable {
        let value: any Encodable
        func encode(to encoder: Encoder) throws { try value.encode(to: encoder) }
    }

    /// Active hub ID used by hp() to prefix paths.
    var activeHubId: String?

    func hp(_ path: String) -> String {
        guard let hubId = activeHubId else { return path }
        return APIService.hubPath(hubId, path)
    }

    /// Mirrors APIService: a hub-owned path never falls back to the bare path.
    func activeHubPath(_ path: String) throws -> String {
        guard let hubId = activeHubId else { throw APIError.noActiveHub }
        return APIService.hubPath(hubId, path)
    }

    func request<T: Decodable>(method: String, path: String, body: (any Encodable)?) async throws -> T {
        let sent = body.flatMap { try? JSONEncoder().encode(AnyEncodable(value: $0)) }.flatMap { String(data: $0, encoding: .utf8) }
        pathLock.withLock {
            _requestedPaths.append(path)
            _requests.append(RecordedRequest(method: method, path: path, body: sent))
        }
        if let stub = requestStub, let result = try stub(method, path) as? T {
            return result
        }
        throw URLError(.unsupportedURL)
    }
}

// MARK: - Helper

private func makeHub(id: String, slug: String = "test-hub") -> SharedHub {
    SharedHub(
        createdAt: "2026-01-01T00:00:00Z",
        createdBy: "pub001",
        description: nil,
        id: id,
        name: "Test Hub",
        phoneNumber: nil,
        phoneNumbers: nil,
        slug: slug,
        status: .active,
        timezone: "UTC",
        updatedAt: "2026-01-01T00:00:00Z"
    )
}

// MARK: - Tests

@MainActor
struct HubManagementViewModelTests {

    // MARK: isActive

    @Test func isActiveReturnsTrueForActiveHub() {
        let ctx = HubContext()
        ctx.setActiveHub("hub-uuid-001")
        let vm = HubManagementViewModel(
            apiService: MockHubAPIService(),
            hubContext: ctx
        )
        let hub = makeHub(id: "hub-uuid-001", slug: "hub-a")
        #expect(vm.isActive(hub) == true)
        UserDefaults.standard.removeObject(forKey: "activeHubId")
    }

    @Test func isActiveReturnsFalseForInactiveHub() {
        let ctx = HubContext()
        ctx.setActiveHub("hub-uuid-001")
        let vm = HubManagementViewModel(
            apiService: MockHubAPIService(),
            hubContext: ctx
        )
        let hub = makeHub(id: "hub-uuid-002", slug: "hub-b")
        #expect(vm.isActive(hub) == false)
        UserDefaults.standard.removeObject(forKey: "activeHubId")
    }

    // MARK: switchHub

    /// The active hub is browsing context, not a decryption credential: a hub
    /// this device holds no epoch in is still switched to (#1262). With no chain
    /// to verify, nothing opens there, which is recorded so the list can say so
    /// ("waiting for an admin to finish setup") — never a blocking error.
    @Test func switchHubUpdatesContextAndFetchesNoHubKey() async {
        let ctx = HubContext()
        ctx.setActiveHub("hub-uuid-001")
        let mockAPI = MockHubAPIService()

        let vm = HubManagementViewModel(
            apiService: mockAPI,
            hubContext: ctx
        )
        let hub = makeHub(id: "hub-uuid-002", slug: "new-hub")
        await vm.switchHub(to: hub)

        #expect(ctx.activeHubId == "hub-uuid-002")
        #expect(vm.isSwitching == false)
        #expect(vm.error == nil)
        #expect(!mockAPI.requestedPaths.contains { $0.hasSuffix("/key") })
        UserDefaults.standard.removeObject(forKey: "activeHubId")
    }
}

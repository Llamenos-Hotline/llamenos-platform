import Foundation

// MARK: - SecurityListViewModel

/// One of the account's security lists (devices, sessions, security history). A read that
/// failed is not an account with no devices or no events: the screen says which it is (#4310).
@Observable
@MainActor
final class SecurityListViewModel<Row> {
    private(set) var rows: [Row] = []
    private(set) var load = ScreenLoad()

    private let fetch: () async throws -> [Row]

    var phase: ListPhase { load.phase(isEmpty: rows.isEmpty) }

    init(fetch: @escaping () async throws -> [Row]) {
        self.fetch = fetch
    }

    func reload() async {
        let (ticket, _) = load.begin()
        do {
            let read = try await fetch()
            guard load.finish(ticket, failure: nil) else { return }
            rows = read
        } catch {
            _ = load.finish(ticket, failure: error.localizedDescription)
        }
    }
}

extension SecurityListViewModel where Row == SharedDevice {
    static func devices(_ apiService: APIService) -> SecurityListViewModel {
        SecurityListViewModel {
            let response: DeviceDetailListResponse = try await apiService.request(method: "GET", path: "/api/devices")
            return response.devices
        }
    }
}

extension SecurityListViewModel where Row == Session {
    static func sessions(_ apiService: APIService) -> SecurityListViewModel {
        SecurityListViewModel {
            let response: SessionListResponse = try await apiService.request(method: "GET", path: "/api/sessions")
            return response.sessions
        }
    }
}

extension SecurityListViewModel where Row == SecurityEventListResponseEvent {
    static func events(_ apiService: APIService) -> SecurityListViewModel {
        SecurityListViewModel {
            let response: SecurityEventListResponse = try await apiService.request(
                method: "GET",
                path: "/api/security-events?limit=50&offset=0"
            )
            return response.events
        }
    }
}

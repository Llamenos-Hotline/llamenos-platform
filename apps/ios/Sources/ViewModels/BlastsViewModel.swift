import Foundation

// MARK: - BlastsViewModel

/// `@MainActor` (#1920 audit): SwiftUI reads this `@Observable` state on the main thread,
/// so every write has to land there too. Unisolated, each `async` method ran on the global
/// executor under Swift 5.9 and wrote state from a GCD worker mid-render — the data race
/// Thread Sanitizer reported in #1918, #2049 and #1811. Network calls still suspend off the
/// main thread inside the API layer; only the state changes are pinned here.
@MainActor
@Observable
final class BlastsViewModel {
    private let apiService: APIService

    var blasts: [AppBlast] = []
    var subscriberStats: BlastSubscriberStats?
    var isLoading = false
    var isSending = false
    var errorMessage: String?
    var showCreateSheet = false

    /// The hub the rows were read from: another hub's are never shown under this one (#4309).
    private var loadedHubId: String?

    init(apiService: APIService) {
        self.apiService = apiService
    }

    // MARK: - Load Blasts

    func loadBlasts() async {
        let hubId = apiService.activeHubId
        if hubId != loadedHubId {
            loadedHubId = hubId
            blasts = []
            subscriberStats = nil
        } else if isLoading {
            return
        }
        isLoading = true
        errorMessage = nil

        do {
            let response: AppBlastsListResponse = try await apiService.request(
                method: "GET",
                path: apiService.hp("/api/blasts")
            )
            // A read for a hub browsed since owns the list and the spinner.
            guard hubId == apiService.activeHubId else { return }
            blasts = response.blasts
        } catch {
            guard hubId == apiService.activeHubId else { return }
            if blasts.isEmpty {
                errorMessage = error.localizedDescription
            }
        }

        isLoading = false
    }

    // MARK: - Load Subscriber Stats

    func loadSubscriberStats() async {
        let hubId = apiService.activeHubId
        do {
            let stats: BlastSubscriberStats = try await apiService.request(
                method: "GET",
                path: apiService.hp("/api/blasts/subscribers/stats")
            )
            guard hubId == apiService.activeHubId else { return }
            subscriberStats = stats
        } catch {
            // Non-critical — stats may not be available
        }
    }

    // MARK: - Create Blast

    func createBlast(name: String, message: String, channels: [String]) async -> Bool {
        isSending = true
        defer { isSending = false }

        do {
            let body = CreateBlastRequest(
                name: name,
                content: AppBlastMessage(body: message, mediaUrl: nil),
                channels: channels
            )
            let _: AppBlastEnvelope = try await apiService.request(
                method: "POST",
                path: apiService.hp("/api/blasts"),
                body: body
            )
            await loadBlasts()
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    // MARK: - Send Blast

    func sendBlast(id: String) async {
        isSending = true
        defer { isSending = false }

        do {
            let _: EmptyResponse = try await apiService.request(
                method: "POST",
                path: apiService.hp("/api/blasts/\(id)/send")
            )
            await loadBlasts()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Schedule Blast

    func scheduleBlast(id: String, at date: Date) async {
        isSending = true
        defer { isSending = false }

        do {
            let body = ScheduleBlastRequest(scheduledAt: ISO8601DateFormatter().string(from: date))
            let _: EmptyResponse = try await apiService.request(
                method: "POST",
                path: apiService.hp("/api/blasts/\(id)/schedule"),
                body: body
            )
            await loadBlasts()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Refresh

    func refresh() async {
        await loadBlasts()
        await loadSubscriberStats()
    }
}

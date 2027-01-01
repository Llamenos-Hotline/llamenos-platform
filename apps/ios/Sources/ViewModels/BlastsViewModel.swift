import Foundation

// MARK: - BlastSendConfirmation

/// A send waiting for the admin's answer: what would be sent, in which hub, and how many
/// subscribers it reaches. Bound to that hub, so switching hubs cannot redirect the send.
struct BlastSendConfirmation: Sendable {
    enum Source: Sendable {
        /// The blast on the create screen. Nothing is stored until the admin confirms.
        case compose(CreateBlastBody)
        /// A draft already in the list.
        case draft(BlastResponse)
    }

    let source: Source
    let hubId: String
    let recipients: Int

    /// The wire names of the channels it goes out on.
    var channels: [String] {
        switch source {
        case .compose(let body): return body.channels.map(\.rawValue)
        case .draft(let blast): return blast.targetChannels
        }
    }

    /// Names the audience size and the channels.
    var message: String {
        let audience = recipients == 1
            ? NSLocalizedString("blast_recipient_count_one", comment: "1 recipient")
            : L10n.format("blast_recipient_count", comment: "N recipients", recipients)
        let names = channels.map { ChannelEnum(rawValue: $0)?.displayName ?? $0 }
        return L10n.format(
            "blast_send_confirm_message",
            comment: "Audience and channels of a send",
            audience,
            names.formatted(.list(type: .and))
        )
    }
}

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

    var blasts: [BlastResponse] = []
    var subscriberStats: SubscriberStatsResponse?
    var isLoading = false
    /// A send, schedule or create is in flight.
    var isSending = false
    /// Why the list or the subscriber numbers could not be read.
    var errorMessage: String?
    /// Why the last send, schedule or create did not happen.
    var actionError: String?
    var confirmation: BlastSendConfirmation?
    var showCreateSheet = false

    /// The hub the rows were read from: another hub's are never shown under this one.
    private var loadedHubId: String?

    init(apiService: APIService) {
        self.apiService = apiService
    }

    // MARK: - Load

    func loadBlasts() async {
        let hubId = apiService.activeHubId
        if let loadedHubId, loadedHubId != hubId {
            // Another hub's rows and messages go. The first read has none to drop, and
            // must not clear what a send that ran before it had to say.
            blasts = []
            subscriberStats = nil
            actionError = nil
            confirmation = nil
        } else if isLoading && loadedHubId == hubId {
            return
        }
        loadedHubId = hubId
        isLoading = true
        errorMessage = nil

        do {
            let response: BlastListResponse = try await apiService.request(
                method: "GET",
                path: try apiService.activeHubPath("/api/blasts")
            )
            // A read for a hub browsed since owns the list and the spinner.
            guard hubId == apiService.activeHubId else { return }
            blasts = response.blasts
        } catch {
            guard hubId == apiService.activeHubId else { return }
            if !APIError.isNoHub(error) { errorMessage = error.localizedDescription }
        }

        isLoading = false
    }

    func loadSubscriberStats() async {
        let hubId = apiService.activeHubId
        do {
            let stats: SubscriberStatsResponse = try await apiService.request(
                method: "GET",
                path: try apiService.activeHubPath("/api/blasts/subscribers/stats")
            )
            guard hubId == apiService.activeHubId else { return }
            subscriberStats = stats
        } catch {
            guard hubId == apiService.activeHubId else { return }
            if !APIError.isNoHub(error) { errorMessage = error.localizedDescription }
        }
    }

    func refresh() async {
        actionError = nil
        await loadBlasts()
        await loadSubscriberStats()
    }

    // MARK: - Send

    /// Count who the composed blast reaches, then wait for the admin's answer.
    func requestSend(name: String, message: String, channels: [ChannelEnum]) async {
        let body = Self.body(name: name, message: message, channels: channels, scheduledAt: nil)
        await askToSend(.compose(body), channels: channels.map(\.rawValue))
    }

    /// Count who a draft reaches, then wait for the admin's answer.
    func requestSend(draft: BlastResponse) async {
        await askToSend(.draft(draft), channels: draft.targetChannels)
    }

    private func askToSend(_ source: BlastSendConfirmation.Source, channels: [String]) async {
        guard !isSending else { return }
        isSending = true
        defer { isSending = false }
        actionError = nil

        do {
            let hubId = try apiService.activeHubIdOrThrow()
            let audience: BlastAudienceResponse = try await apiService.request(
                method: "GET",
                path: APIService.hubPath(hubId, "/api/blasts/audience?channels=\(channels.joined(separator: ","))")
            )
            guard hubId == apiService.activeHubId else { return }
            confirmation = BlastSendConfirmation(source: source, hubId: hubId, recipients: audience.recipients)
        } catch {
            actionError = Self.reason(error)
        }
    }

    func cancelSend() {
        confirmation = nil
    }

    /// Send what the admin confirmed. Takes the value the alert showed: SwiftUI clears the
    /// alert's binding as the button is tapped.
    func confirmSend(_ pending: BlastSendConfirmation) async {
        guard !isSending else { return }
        isSending = true
        defer { isSending = false }
        confirmation = nil
        actionError = nil

        switch pending.source {
        case .draft(let blast):
            await send(blast.id, hubId: pending.hubId) { $0 }
        case .compose(let body):
            guard let created = await create(body, hubId: pending.hubId) else { return }
            showCreateSheet = false
            await send(created.id, hubId: pending.hubId) { reason in
                L10n.format("blast_not_sent_draft_kept", comment: "Saved, not sent, and why", reason)
            }
        }
    }

    // MARK: - Schedule

    /// Create the blast already scheduled: one call, so a refused time leaves nothing behind.
    func schedule(name: String, message: String, channels: [ChannelEnum], at date: Date) async -> Bool {
        guard !isSending else { return false }
        isSending = true
        defer { isSending = false }
        actionError = nil

        do {
            let hubId = try apiService.activeHubIdOrThrow()
            let body = Self.body(name: name, message: message, channels: channels, scheduledAt: date)
            return await create(body, hubId: hubId) != nil
        } catch {
            actionError = Self.reason(error)
            return false
        }
    }

    // MARK: - Writes

    private func create(_ body: CreateBlastBody, hubId: String) async -> BlastResponse? {
        do {
            let envelope: BlastEnvelopeResponse = try await apiService.request(
                method: "POST",
                path: APIService.hubPath(hubId, "/api/blasts"),
                wireBody: body
            )
            show(envelope.blast, from: hubId)
            return envelope.blast
        } catch {
            actionError = Self.reason(error)
            return nil
        }
    }

    private func send(_ id: String, hubId: String, failure: (String) -> String) async {
        do {
            let envelope: BlastEnvelopeResponse = try await apiService.request(
                method: "POST",
                path: APIService.hubPath(hubId, "/api/blasts/\(id)/send")
            )
            show(envelope.blast, from: hubId)
        } catch {
            actionError = failure(Self.reason(error))
            await loadBlasts()
        }
    }

    /// Put a blast the server just answered with into the list, if that hub is still browsed.
    private func show(_ blast: BlastResponse, from hubId: String) {
        guard hubId == apiService.activeHubId else { return }
        if let index = blasts.firstIndex(where: { $0.id == blast.id }) {
            blasts[index] = blast
        } else {
            blasts.insert(blast, at: 0)
        }
    }

    private static func body(name: String, message: String, channels: [ChannelEnum], scheduledAt: Date?) -> CreateBlastBody {
        // `content` is `{ body }`; codegen types it as the map that also carries one message per language.
        CreateBlastBody(
            channels: channels,
            content: ["body": .string(message)],
            defaultLanguage: "en",
            name: name,
            scheduledAt: scheduledAt
        )
    }

    /// The server's own refusals in the admin's words; anything else as `APIError` says it.
    private static func reason(_ error: Error) -> String {
        if case .requestFailed(_, let body)? = error as? APIError,
           let code = APIError.errorCode(body: body).flatMap(BlastErrorCode.init(rawValue:)) {
            switch code {
            case .blastDailyLimit:
                return NSLocalizedString("blast_error_daily_limit", comment: "Daily blast limit reached")
            case .blastSchedulePast:
                return NSLocalizedString("blast_error_schedule_past", comment: "Scheduled time has passed")
            }
        }
        return error.localizedDescription
    }
}

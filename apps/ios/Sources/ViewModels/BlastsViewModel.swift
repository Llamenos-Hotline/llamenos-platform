import Foundation

// MARK: - BlastSendConfirmation

/// A send, now or at a set time, waiting for the admin's answer: what would be sent, in which
/// hub, and how many subscribers it reaches. Bound to that hub, so switching hubs cannot
/// redirect it.
struct BlastSendConfirmation: Sendable {
    enum Source: Sendable {
        /// The blast on the create screen, scheduled if it carries a time. Nothing is stored
        /// until the admin confirms.
        case compose(CreateBlastBody)
        /// A draft already in the list.
        case draft(BlastResponse)
    }

    let source: Source
    let hubId: String
    let hubName: String
    let recipients: Int

    /// The wire names of the channels it goes out on.
    var channels: [String] {
        switch source {
        case .compose(let body): return body.channels.map(\.rawValue)
        case .draft(let blast): return blast.targetChannels
        }
    }

    /// When it goes out, or nil for now.
    var scheduledAt: Date? {
        if case .compose(let body) = source { return body.scheduledAt }
        return nil
    }

    var title: String {
        scheduledAt == nil
            ? NSLocalizedString("blast_send_confirm_title", comment: "Send this blast now?")
            : NSLocalizedString("blast_schedule_confirm_title", comment: "Schedule this blast?")
    }

    var confirmLabel: String {
        scheduledAt == nil
            ? NSLocalizedString("blast_send_now", comment: "Send Now")
            : NSLocalizedString("blast_confirm_schedule", comment: "Confirm Schedule")
    }

    /// Names the hub, the audience size, the channels and, for a scheduled one, the time.
    var message: String {
        let audience = recipients == 1
            ? NSLocalizedString("blast_recipient_count_one", comment: "1 recipient")
            : L10n.format("blast_recipient_count", comment: "N recipients", recipients)
        let names = channels.map { ChannelEnum(rawValue: $0)?.displayName ?? $0 }.formatted(.list(type: .and))
        guard let scheduledAt else {
            return L10n.format(
                "blast_send_confirm_message",
                comment: "Hub, audience and channels of a send",
                hubName, audience, names
            )
        }
        return L10n.format(
            "blast_schedule_confirm_message",
            comment: "Hub, audience, channels and time of a scheduled send",
            hubName, audience, names, scheduledAt.formatted(date: .abbreviated, time: .shortened)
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
    private let hubName: @MainActor (String) -> String?

    var blasts: [BlastResponse] = []
    var subscriberStats: SubscriberStatsResponse?
    var isLoading = false
    /// A send, schedule or create is in flight.
    var isSending = false
    /// Why the list or the subscriber numbers could not be read.
    var errorMessage: String?
    /// Why the last send, schedule or create did not happen, or that nobody knows whether it did.
    var actionError: String?
    var confirmation: BlastSendConfirmation?
    /// The hub the create sheet was opened in, and so the one it writes to whatever is browsed
    /// by then; nil while the sheet is closed.
    private(set) var createHubId: String?
    var showCreateSheet: Bool { createHubId != nil }

    /// The hub the rows were read from: another hub's are never shown under this one (#4309).
    private var loadedHubId: String?

    /// - Parameter hubName: the name of one of the user's hubs, or nil if it is not known.
    init(apiService: APIService, hubName: @escaping @MainActor (String) -> String?) {
        self.apiService = apiService
        self.hubName = hubName
    }

    // MARK: - Create sheet

    func openCreateSheet() {
        actionError = nil
        do {
            createHubId = try apiService.activeHubIdOrThrow()
        } catch {
            actionError = Self.reason(error)
        }
    }

    /// Close the sheet, and drop what it had to say with it — except that a blast may have gone
    /// through, which is for the list now showing to answer. SwiftUI reports a dismissal the view
    /// model made itself, and by then the message is what the send that followed had to say, so
    /// closing a closed sheet changes nothing.
    func closeCreateSheet() {
        guard showCreateSheet else { return }
        createHubId = nil
        confirmation = nil
        if actionError != Self.outcomeUnknown { actionError = nil }
    }

    // MARK: - Load

    func loadBlasts() async {
        let hubId = apiService.activeHubId
        if let loadedHubId, loadedHubId != hubId {
            // Another hub's rows and messages go. The first read has none to drop, and
            // must not clear what a send that ran before it had to say.
            blasts = []
            subscriberStats = nil
            dropListMessages()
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
        dropListMessages()
        await loadBlasts()
        await loadSubscriberStats()
    }

    /// Forget what the list had to say or ask. While the create sheet is open both belong to
    /// the sheet, which stays on its own hub when another is browsed.
    private func dropListMessages() {
        guard !showCreateSheet else { return }
        actionError = nil
        confirmation = nil
    }

    // MARK: - Send

    /// Count who the composed blast reaches, then wait for the admin's answer. With
    /// `scheduledAt` it is to go out then, not now.
    func requestSend(name: String, message: String, channels: [ChannelEnum], scheduledAt: Date? = nil) async {
        guard let createHubId else { return }
        let body = Self.body(name: name, message: message, channels: channels, scheduledAt: scheduledAt)
        await askToSend(.compose(body), channels: channels.map(\.rawValue), hubId: createHubId) {
            self.createHubId == createHubId
        }
    }

    /// Count who a draft reaches, then wait for the admin's answer.
    func requestSend(draft: BlastResponse) async {
        // The hub the row was read from, which the browsed one may no longer be.
        guard let loadedHubId else { return }
        await askToSend(.draft(draft), channels: draft.targetChannels, hubId: loadedHubId) {
            self.apiService.activeHubId == loadedHubId
        }
    }

    /// - Parameter isStillAsked: whether the screen that asked is still there for the answer.
    private func askToSend(
        _ source: BlastSendConfirmation.Source,
        channels: [String],
        hubId: String,
        isStillAsked: () -> Bool
    ) async {
        guard !isSending else { return }
        isSending = true
        defer { isSending = false }
        actionError = nil

        do {
            let audience: BlastAudienceResponse = try await apiService.request(
                method: "GET",
                path: APIService.hubPath(hubId, "/api/blasts/audience?channels=\(channels.joined(separator: ","))")
            )
            guard isStillAsked() else { return }
            confirmation = BlastSendConfirmation(
                source: source,
                hubId: hubId,
                hubName: hubName(hubId) ?? hubId,
                recipients: audience.recipients
            )
        } catch {
            guard isStillAsked() else { return }
            actionError = Self.reason(error)
        }
    }

    func cancelSend() {
        confirmation = nil
    }

    /// Send, or schedule, what the admin confirmed. Takes the value the alert showed: SwiftUI
    /// clears the alert's binding as the button is tapped.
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
            // A scheduled blast is one call, so a refused time leaves nothing behind.
            guard let created = await create(body, hubId: pending.hubId) else { return }
            closeCreateSheet()
            guard body.scheduledAt == nil else { return }
            await send(created.id, hubId: pending.hubId) { reason in
                L10n.format("blast_not_sent_draft_kept", comment: "Saved, not sent, and why", reason)
            }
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
            // A plain create sends nothing, whether or not the draft was stored. A scheduled one
            // that was stored will go out, so trying again could send it twice: the sheet closes
            // on the list, which shows whether it is there.
            let mayGoOut = body.scheduledAt != nil && Self.isOutcomeUnknown(error)
            actionError = mayGoOut ? Self.outcomeUnknown : Self.reason(error)
            if mayGoOut { closeCreateSheet() }
            await loadBlasts()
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
            actionError = Self.isOutcomeUnknown(error) ? Self.outcomeUnknown : failure(Self.reason(error))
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

    private static var outcomeUnknown: String {
        NSLocalizedString("blast_outcome_unknown", comment: "No answer: it may or may not have gone through")
    }

    /// Whether a write that failed this way may still have been done: the answer was lost,
    /// unreadable or the server's own failure, rather than a refusal.
    private static func isOutcomeUnknown(_ error: Error) -> Bool {
        switch error as? APIError {
        case .networkError?, .decodingError?: return true
        case .requestFailed(let status, _)?: return status == 0 || status == 408 || status >= 500
        default: return false
        }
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

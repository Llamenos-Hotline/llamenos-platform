import Foundation

// MARK: - ListPhase

/// What a screen has to show for something it reads from the server. "Nothing there" and
/// "could not be read" are different answers: a screen says `empty` only after a read
/// that succeeded (#4310).
enum ListPhase: Equatable, Sendable {
    case loading
    case failed(String)
    case empty
    case content
}

// MARK: - ScreenLoad

/// One screen's read of the server: which hub it is for, whether it is running, and how the
/// last one ended. The newest read wins: an answer that lands after a newer read began, or
/// after another hub is browsed, is dropped, so one hub's rows are never shown or saved as
/// another's (#4309).
struct ScreenLoad: Sendable {
    /// Names one read. Only the newest one may write the screen.
    struct Ticket: Sendable, Equatable {
        let generation: Int
        let hubId: String?
    }

    /// The hub the held value was read for; `nil` for a deployment-wide read.
    private(set) var hubId: String?
    private(set) var isLoading = false
    /// A read for ``hubId`` has succeeded, so what is held is that hub's.
    private(set) var isLoaded = false
    /// Why the last read failed, or `nil`.
    private(set) var failure: String?
    private var generation = 0

    /// Starts a read for `hubId`. `hubChanged` tells the caller to drop what it holds.
    mutating func begin(hubId: String? = nil) -> (ticket: Ticket, hubChanged: Bool) {
        let hubChanged = hubId != self.hubId
        if hubChanged {
            self.hubId = hubId
            isLoaded = false
        }
        generation += 1
        isLoading = true
        failure = nil
        return (Ticket(generation: generation, hubId: hubId), hubChanged)
    }

    /// Whether `ticket` is still the read the screen waits for.
    func isCurrent(_ ticket: Ticket) -> Bool { ticket.generation == generation }

    /// Ends the read `ticket` names. `false` when a newer one superseded it.
    mutating func finish(_ ticket: Ticket, failure: String?) -> Bool {
        guard isCurrent(ticket) else { return false }
        isLoading = false
        self.failure = failure
        if failure == nil { isLoaded = true }
        return true
    }

    /// What to show for a value that has nothing in it when `isEmpty`.
    func phase(isEmpty: Bool) -> ListPhase {
        guard isEmpty else { return .content }
        if isLoading { return .loading }
        if let failure { return .failed(failure) }
        return isLoaded ? .empty : .loading
    }

    /// What to show for a form: its controls only once the values it would save have been read.
    var formPhase: ListPhase { phase(isEmpty: !isLoaded) }
}

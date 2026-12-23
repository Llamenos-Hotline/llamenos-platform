import Foundation

/// One configured channel in the server's list. The codegen names the type of a
/// `channels` element after the response it sits in, and not after its schema
/// (`ChannelIdentity` is generated too, but no response carries it).
typealias ChannelAssignment = ChannelClass

/// One status for channels and numbers (`channelAssignmentStatusSchema`); the codegen names it
/// after the first property it meets that carries it.
typealias ChannelAssignmentStatus = SharedAssignedNumberStatus

extension ChannelAssignmentStatus {
    /// Whether deliveries under this status are refused (#3954): nobody holds the item, an
    /// archived hub does, or the hub it reaches has switched the channel off. The screen must
    /// say so wherever it shows one.
    var refused: Bool { self == .unassigned || self == .archivedHub || self == .switchedOff }
}

// MARK: - ChannelAssignmentsViewModel

/// What the instance administrator does here: gives each messaging channel and each
/// receiving number to the hub whose messages it carries (#3954).
///
/// Which hub a channel belongs to is decided by instance authority alone (#3943), once
/// for the whole instance, so every path here is the global `/api/provider-setup/...`
/// one and none goes through `hp()`. A channel no hub has been given is not an error
/// state: it is a state the server reports (`unassigned`), and the screen says its
/// messages are refused until someone assigns it.
///
/// `@MainActor` for the reason `HubManagementViewModel` gives: SwiftUI reads this state
/// on the main thread.
@MainActor
@Observable
final class ChannelAssignmentsViewModel {
    private let apiService: any HubAPIServiceProtocol

    // MARK: - State

    var channels: [ChannelAssignment] = []
    var numbers: [ChannelAssignmentsResponseNumber] = []
    /// The hubs a channel or number can be given to: active ones only.
    private(set) var hubs: [SharedHub] = []
    /// Every hub's name, archived ones too: an archived hub still holds what it held.
    private(set) var hubNames: [String: String] = [:]
    var isLoading = false
    var isSaving = false
    var error: Error?
    var errorMessage: String? { error?.localizedDescription }
    /// The number typed in the "give a number to a hub" form, and the hub chosen for it.
    var newNumber = ""
    var newNumberHubID: String?

    init(apiService: any HubAPIServiceProtocol) {
        self.apiService = apiService
    }

    // MARK: - Derived

    /// Channels whose messages are refused until an active hub is given them.
    var refusedChannels: [ChannelAssignment] {
        channels.filter { $0.status.refused }
    }

    var canGiveNewNumber: Bool {
        !isSaving && !newNumber.trimmingCharacters(in: .whitespaces).isEmpty && newNumberHubID != nil
    }

    func hubName(_ hubID: String) -> String {
        hubNames[hubID] ?? hubID
    }

    // MARK: - Loading

    func load() async {
        isLoading = true
        defer { isLoading = false }
        error = nil
        do {
            let assignments: ChannelAssignmentsResponse = try await apiService.request(
                method: "GET", path: "/api/provider-setup/channel-assignments"
            )
            let all: HubsListResponse = try await apiService.request(method: "GET", path: "/api/hubs")
            hubs = all.hubs.filter { assignments.activeHubIDS.contains($0.id) }
            hubNames = Dictionary(all.hubs.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
            apply(assignments)
        } catch {
            self.error = error
        }
    }

    // MARK: - Changes

    /// Give `channel` to `hubID`, or release it (nil). The server answers with the list
    /// after the change, which is what the screen shows; a refusal leaves the list as it was.
    func assign(channel: SharedAssignChannelRequestChannel, to hubID: String?) async {
        await save {
            try await self.apiService.request(
                method: "PUT", path: "/api/provider-setup/channel-assignments",
                body: AssignChannelRequest(channel: channel, hubID: hubID)
            )
        }
    }

    /// Give `number` to `hubID`, or release it (nil).
    func assign(number: String, to hubID: String?) async {
        await save { try await self.putNumber(number, to: hubID) }
    }

    /// Give the number typed in the form to the hub chosen for it; the form empties once it is accepted.
    func giveNewNumber() async {
        guard canGiveNewNumber, let hubID = newNumberHubID else { return }
        let number = newNumber.trimmingCharacters(in: .whitespaces)
        if await save({ try await self.putNumber(number, to: hubID) }) {
            newNumber = ""
        }
    }

    private func putNumber(_ number: String, to hubID: String?) async throws -> ChannelAssignmentsResponse {
        try await apiService.request(
            method: "PUT", path: "/api/provider-setup/number-assignments",
            body: AssignNumberRequest(hubID: hubID, number: number)
        )
    }

    @discardableResult
    private func save(_ request: () async throws -> ChannelAssignmentsResponse) async -> Bool {
        isSaving = true
        defer { isSaving = false }
        error = nil
        do {
            apply(try await request())
            return true
        } catch {
            self.error = error
            return false
        }
    }

    private func apply(_ assignments: ChannelAssignmentsResponse) {
        channels = assignments.channels
        numbers = assignments.numbers
    }
}

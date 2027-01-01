import Foundation
import UIKit

// MARK: - ShiftAdminViewModel

/// View model backing the shift admin surfaces (the schedule, ring groups, fallback
/// group, overrides, join/leave requests). Mirrors the desktop admin sections
/// (`admin-sections/ring-groups-section.tsx`, `shift-overrides-section.tsx` and
/// the requests/availability tabs of `src/client/routes/shifts.tsx`).
///
/// Every read/write is scoped to the active hub via `apiService.hp` — an admin
/// manages the hub they are looking at, consistent with the browsing-data rule
/// in ShiftsViewModel. Routing picks up changes server-side immediately; these
/// methods always re-read from the server after a mutation rather than trusting
/// the mutation response.
///
/// A read's answer is applied only while the hub it was asked of is still the browsed one,
/// and changing hub drops the previous hub's rows: one hub's never appear under another.
///
/// `@MainActor` because this is `@Observable` state that SwiftUI reads on the main
/// thread. Unannotated, every `async` method ran on the global executor and wrote
/// `ringGroups`, `isLoading`, `errorMessage`… from a GCD worker while the view body read
/// them (Thread Sanitizer reports each of those as a data race), and an Observation
/// write that lands while a body is being evaluated is never delivered: Ring Group
/// detail kept its spinner after the server had answered in 72 ms (#2049, the same
/// defect class as #1918). Network calls still suspend off the main thread inside
/// `APIService`; only the state changes are pinned here.
@MainActor
@Observable
final class ShiftAdminViewModel {
    private let apiService: APIService
    private let cryptoService: CryptoService
    private let hubContext: HubContext

    // MARK: - Public State

    /// Ring groups of the active hub (list payload carries member counts).
    var ringGroups: [RingGroup] = []

    /// The ring group whose detail sheet is open, including its members.
    var ringGroupDetail: RingGroupDetailResponse?

    /// Overrides inside the currently selected date range.
    var overrides: [Override] = []

    /// Each override's note, opened on this device (#2778). Keyed by override
    /// id; an override with no note has no entry.
    private(set) var openedNotes: [String: OpenedShiftField] = [:]

    /// Pending join/leave requests awaiting review.
    var requests: [Request] = []

    /// Pubkeys in the fallback ring group (who is rung when no shift matches).
    var fallbackPubkeys: [String] = []

    /// Active members of the active hub, for member pickers.
    var users: [UserListResponseUser] = []

    /// Shifts of the active hub (the schedule, override scope picker, request shift names).
    var shifts: [Shift] = []

    /// Every member's display name, deactivated members' included, for naming who filed a request.
    private(set) var memberNames: [String: String] = [:]

    /// The hub the rows above were read from.
    private var loadedHubId: String?

    /// Why the member list could not be read. Kept apart from `errorMessage` so the shift
    /// editor can say so rather than showing a hub with no volunteers.
    private(set) var usersError: String?

    /// Inclusive date range filtering the overrides list. Defaults to the next
    /// 60 days, matching the desktop panel's "today through end of next month".
    var overrideFrom: Date = Date()
    var overrideTo: Date = Calendar(identifier: .gregorian).date(byAdding: .day, value: 60, to: Date()) ?? Date()

    /// Whether a load is in progress (any section).
    var isLoading: Bool = false

    /// Whether a mutation is in progress (disables buttons while saving).
    var isSaving: Bool = false

    /// Error message from the last failed operation.
    var errorMessage: String?

    /// Success message after an action.
    var successMessage: String?

    // MARK: - Initialization

    init(apiService: APIService, cryptoService: CryptoService, hubContext: HubContext) {
        self.apiService = apiService
        self.cryptoService = cryptoService
        self.hubContext = hubContext
    }

    // MARK: - Hub Scoping

    private func dropOtherHubsRows() {
        guard loadedHubId != hubContext.activeHubId else { return }
        loadedHubId = hubContext.activeHubId
        ringGroups = []
        ringGroupDetail = nil
        overrides = []
        openedNotes = [:]
        requests = []
        fallbackPubkeys = []
        users = []
        memberNames = [:]
        usersError = nil
        shifts = []
    }

    /// Run one read for the browsed hub. Nil when the hub changed while it was in flight, so
    /// the caller drops the answer — and the failure, which was the other hub's.
    private func browsedHubRead<T>(_ read: () async throws -> T) async throws -> T? {
        dropOtherHubsRows()
        let hubId = hubContext.activeHubId
        do {
            let answer = try await read()
            guard hubContext.activeHubId == hubId else {
                dropOtherHubsRows()
                return nil
            }
            return answer
        } catch {
            if hubContext.activeHubId != hubId {
                dropOtherHubsRows()
                return nil
            }
            if Task.isCancelled { return nil }
            throw error
        }
    }

    // MARK: - Users (member pickers)

    /// Load hub members for the ring group / fallback / substitute pickers and for names.
    func loadUsers() async {
        do {
            let path = apiService.hp("/api/users")
            let answer: UserListResponse? = try await browsedHubRead {
                try await apiService.request(method: "GET", path: path)
            }
            guard let response = answer else { return }
            users = response.users.filter { $0.active }
            memberNames = Dictionary(response.users.map { ($0.pubkey, $0.name) }, uniquingKeysWith: { first, _ in first })
            usersError = nil
        } catch {
            if Task.isCancelled { return }
            usersError = error.localizedDescription
            // A picker without the users:read permission stays empty rather than
            // masking the screen's own error with a secondary one.
            if errorMessage == nil { errorMessage = error.localizedDescription }
        }
    }

    /// Load shifts for the override scope picker and request shift-name lookup.
    func loadShifts() async {
        do {
            // No hub is no shifts — never the last hub's (#2461, #2478).
            let answer = try await browsedHubRead {
                try await apiService.getHubOwned("/api/shifts", as: ShiftsListResponse.self)
            }
            if let answer { shifts = answer.rows(\.shifts) }
        } catch {
            if Task.isCancelled { return }
            if errorMessage == nil { errorMessage = error.localizedDescription }
        }
    }

    /// Display name for a shift row referenced by id (request rows, override scope).
    func shiftName(for shiftId: String) -> String {
        guard let shift = shifts.first(where: { $0.id == shiftId }) else { return shiftId }
        return shift.encryptedName.isEmpty ? shift.timeRangeDisplay : shift.encryptedName
    }

    // MARK: - Schedule

    func loadSchedule() async {
        isLoading = true
        errorMessage = nil
        await loadShifts()
        isLoading = false
    }

    /// Create a shift, or change `existing`. The server rings from this schedule as soon as it
    /// is written; the list is then re-read rather than trusting the response.
    func saveShift(_ draft: ShiftDraft, editing existing: Shift?) async -> Bool {
        guard draft.canSave, !isSaving else { return false }
        isSaving = true
        defer { isSaving = false }
        errorMessage = nil
        successMessage = nil
        do {
            if let existing {
                guard let body = draft.updateBody(from: existing) else { return true }
                try await apiService.request(
                    method: "PATCH",
                    path: try apiService.activeHubPath("/api/shifts/\(existing.id)"),
                    wireBody: body
                )
            } else {
                try await apiService.request(
                    method: "POST",
                    path: try apiService.activeHubPath("/api/shifts"),
                    wireBody: draft.createBody(id: UUID().uuidString)
                )
            }
            successMessage = NSLocalizedString("common_success", comment: "Success")
            await loadSchedule()
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    /// Delete a shift. Needs the confirmation only its dialog mints (#2575).
    func deleteShift(id: String, confirmed: DeletionConfirmed) async {
        guard confirmed.authorises(.shift, id) else {
            errorMessage = DeletionConfirmed.mismatchMessage
            return
        }
        errorMessage = nil
        successMessage = nil
        do {
            let _: OkResponse = try await apiService.request(
                method: "DELETE",
                path: try apiService.activeHubPath("/api/shifts/\(id)")
            )
            successMessage = NSLocalizedString("common_deleted", comment: "Deleted")
            await loadSchedule()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Ring Groups

    func loadRingGroups() async {
        isLoading = true
        errorMessage = nil
        do {
            // No hub is no ring groups — never the last hub's (#2461, #2478).
            let answer = try await browsedHubRead {
                try await apiService.getHubOwned("/api/ring-groups", as: RingGroupListResponse.self)
            }
            if let answer { ringGroups = answer.rows(\.ringGroups) }
        } catch {
            errorMessage = error.localizedDescription
        }
        isLoading = false
    }

    /// Create a ring group. The client generates the UUID (AAD binding) exactly
    /// like desktop's `crypto.randomUUID()`.
    func createRingGroup(name: String) async -> Bool {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        isSaving = true
        errorMessage = nil
        successMessage = nil
        do {
            let body = CreateRingGroupBody(encryptedName: trimmed, id: UUID().uuidString)
            let _: RingGroupDetailResponse = try await apiService.request(
                method: "POST",
                path: try apiService.activeHubPath("/api/ring-groups"),
                body: body
            )
            successMessage = NSLocalizedString("common_success", comment: "Success")
            await loadRingGroups()
            isSaving = false
            return true
        } catch {
            errorMessage = error.localizedDescription
            isSaving = false
            return false
        }
    }

    func renameRingGroup(id: String, name: String) async -> Bool {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        isSaving = true
        errorMessage = nil
        do {
            let body = UpdateRingGroupBody(encryptedName: trimmed)
            let detail: RingGroupDetailResponse = try await apiService.request(
                method: "PUT",
                path: try apiService.activeHubPath("/api/ring-groups/\(id)"),
                body: body
            )
            ringGroupDetail = detail
            successMessage = NSLocalizedString("common_success", comment: "Success")
            await loadRingGroups()
            isSaving = false
            return true
        } catch {
            errorMessage = error.localizedDescription
            isSaving = false
            return false
        }
    }

    /// The server restricts deletion of a group still referenced by a shift;
    /// that 409 surfaces in `errorMessage` verbatim. Needs the confirmation only its dialog
    /// mints (#2575).
    func deleteRingGroup(id: String, confirmed: DeletionConfirmed) async {
        guard confirmed.authorises(.ringGroup, id) else {
            errorMessage = DeletionConfirmed.mismatchMessage
            return
        }
        errorMessage = nil
        successMessage = nil
        do {
            let _: OkResponse = try await apiService.request(
                method: "DELETE",
                path: try apiService.activeHubPath("/api/ring-groups/\(id)")
            )
            successMessage = NSLocalizedString("common_deleted", comment: "Deleted")
            await loadRingGroups()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func loadRingGroupDetail(id: String) async {
        errorMessage = nil
        do {
            let path = try apiService.activeHubPath("/api/ring-groups/\(id)")
            let detail: RingGroupDetailResponse? = try await browsedHubRead {
                try await apiService.request(method: "GET", path: path)
            }
            if let detail { ringGroupDetail = detail }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func addRingGroupMembers(groupId: String, pubkeys: [String]) async {
        guard !pubkeys.isEmpty else { return }
        errorMessage = nil
        do {
            let body = RingGroupMembersBody(pubkeys: pubkeys)
            let detail: RingGroupDetailResponse = try await apiService.request(
                method: "POST",
                path: try apiService.activeHubPath("/api/ring-groups/\(groupId)/members"),
                body: body
            )
            ringGroupDetail = detail
            await loadRingGroups()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func removeRingGroupMember(groupId: String, pubkey: String) async {
        errorMessage = nil
        do {
            let body = RingGroupMembersBody(pubkeys: [pubkey])
            let detail: RingGroupDetailResponse = try await apiService.request(
                method: "DELETE",
                path: try apiService.activeHubPath("/api/ring-groups/\(groupId)/members"),
                body: body
            )
            ringGroupDetail = detail
            await loadRingGroups()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Fallback Group

    /// Load the fallback ring group (the pubkeys rung when no schedule matches).
    func loadFallback() async {
        errorMessage = nil
        do {
            // No hub is no fallback group — never the last hub's (#2461, #2478).
            let answer = try await browsedHubRead {
                try await apiService.getHubOwned("/api/shifts/fallback", as: FallbackGroup.self)
            }
            if let answer { fallbackPubkeys = answer.rows(\.userPubkeys) }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// The routing pipeline reads this set per incoming call (epic 370), so a
    /// write is live immediately; state is then re-read from the server.
    func setFallback(pubkeys: [String]) async {
        guard !isSaving else { return }
        isSaving = true
        errorMessage = nil
        do {
            let body = FallbackGroup(userPubkeys: pubkeys)
            let _: FallbackGroup = try await apiService.request(
                method: "PUT",
                path: try apiService.activeHubPath("/api/shifts/fallback"),
                body: body
            )
            await loadFallback()
        } catch {
            errorMessage = error.localizedDescription
        }
        isSaving = false
    }

    // MARK: - Overrides

    func loadOverrides() async {
        isLoading = true
        errorMessage = nil
        do {
            let from = DateFormatting.wireDateString(from: overrideFrom)
            let to = DateFormatting.wireDateString(from: overrideTo)
            // No hub is no overrides — never the last hub's (#2461, #2478).
            let answer = try await browsedHubRead {
                try await apiService.getHubOwned(
                    "/api/shifts/overrides?from=\(from)&to=\(to)", as: ShiftOverrideListResponse.self
                )
            }
            if let answer {
                overrides = answer.rows(\.overrides).sorted { $0.date < $1.date }
                openedNotes = overrides.reduce(into: [:]) { opened, override in
                    opened[override.id] = OpenedShiftField.open(override.encryptedNote, as: .overrideNote, with: cryptoService)
                }
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        isLoading = false
    }

    /// Create an override. `shiftId == nil` means "all shifts on this date"
    /// (the desktop panel's only mode); a specific shift scopes it.
    ///
    /// The note is sealed in Rust to this device, the hub's admins and its
    /// `shifts:manage-overrides` holders before it is sent (#2778).
    func createOverride(
        shiftId: String?,
        date: Date,
        type: SharedCreateShiftOverrideBodyType,
        substitutePubkeys: [String]?,
        note: String?
    ) async -> Bool {
        isSaving = true
        errorMessage = nil
        successMessage = nil
        do {
            let trimmedNote = note?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            var sealedNote: SealedShiftField?
            if !trimmedNote.isEmpty {
                let readers = try await ShiftFieldReaders.readers(for: .overrideNote, apiService: apiService)
                sealedNote = try cryptoService.sealShiftField(
                    purpose: .overrideNote,
                    plaintext: trimmedNote,
                    readerPubkeys: readers
                )
            }
            let body = CreateShiftOverrideBody(
                date: DateFormatting.wireDateString(from: date),
                encryptedNote: sealedNote,
                id: UUID().uuidString,
                shiftID: shiftId,
                type: type,
                userPubkeys: type == .substitute ? substitutePubkeys : nil
            )
            let _: Override = try await apiService.request(
                method: "POST",
                path: try apiService.activeHubPath("/api/shifts/overrides"),
                body: body
            )
            successMessage = NSLocalizedString("common_success", comment: "Success")
            await loadOverrides()
            isSaving = false
            return true
        } catch {
            errorMessage = error.localizedDescription
            isSaving = false
            return false
        }
    }

    /// Delete a shift override. Needs the confirmation only its dialog mints (#2575).
    func deleteOverride(id: String, confirmed: DeletionConfirmed) async {
        guard confirmed.authorises(.shiftOverride, id) else {
            errorMessage = DeletionConfirmed.mismatchMessage
            return
        }
        errorMessage = nil
        successMessage = nil
        do {
            let _: OkResponse = try await apiService.request(
                method: "DELETE",
                path: try apiService.activeHubPath("/api/shifts/overrides/\(id)")
            )
            successMessage = NSLocalizedString("common_deleted", comment: "Deleted")
            await loadOverrides()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Join/Leave Requests

    func loadRequests() async {
        isLoading = true
        errorMessage = nil
        do {
            // No hub is no requests — never the last hub's (#2461, #2478).
            let answer = try await browsedHubRead {
                try await apiService.getHubOwned("/api/shifts/requests", as: ShiftJoinRequestListResponse.self)
            }
            if let answer { requests = answer.rows(\.requests) }
        } catch {
            errorMessage = error.localizedDescription
        }
        isLoading = false
    }

    /// Approve or deny a pending request. Approval mutates the shift roster (or
    /// ring group membership) server-side, so the shifts list is reloaded too.
    func reviewRequest(id: String, approve: Bool) async {
        errorMessage = nil
        successMessage = nil
        do {
            let body = ReviewShiftJoinRequestBody(status: approve ? .approved : .denied)
            let _: ShiftJoinRequestResponse = try await apiService.request(
                method: "POST",
                path: try apiService.activeHubPath("/api/shifts/requests/\(id)/\(approve ? "approve" : "reject")"),
                body: body
            )
            successMessage = NSLocalizedString("common_success", comment: "Success")
            await loadRequests()
            await loadShifts()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

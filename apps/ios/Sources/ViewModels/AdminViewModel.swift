import Foundation
import UIKit

// MARK: - AdminTab

/// Sub-tabs within the admin section.
enum AdminTab: String, CaseIterable, Sendable {
    case volunteers
    case bans
    case auditLog
    case invites
    case customFields
    case reportCategories
    case telephonySettings
    case callSettings
    case ivrSettings
    case transcriptionSettings
    case spamSettings
    case systemHealth

    var title: String {
        switch self {
        case .volunteers: return NSLocalizedString("admin_tab_users", comment: "Volunteers")
        case .bans: return NSLocalizedString("admin_tab_bans", comment: "Ban List")
        case .auditLog: return NSLocalizedString("admin_tab_audit", comment: "Audit Log")
        case .invites: return NSLocalizedString("admin_tab_invites", comment: "Invites")
        case .customFields: return NSLocalizedString("admin_tab_fields", comment: "Fields")
        case .reportCategories: return NSLocalizedString("admin_report_categories", comment: "Report Categories")
        case .telephonySettings: return NSLocalizedString("admin_telephony_settings", comment: "Telephony")
        case .callSettings: return NSLocalizedString("admin_call_settings", comment: "Call Settings")
        case .ivrSettings: return NSLocalizedString("admin_ivr_settings", comment: "IVR Languages")
        case .transcriptionSettings: return NSLocalizedString("admin_transcription_settings", comment: "Transcription")
        case .spamSettings: return NSLocalizedString("admin_spam_settings", comment: "Spam Settings")
        case .systemHealth: return NSLocalizedString("admin_system_health", comment: "System Health")
        }
    }

    var icon: String {
        switch self {
        case .volunteers: return "person.3.fill"
        case .bans: return "hand.raised.fill"
        case .auditLog: return "list.clipboard.fill"
        case .invites: return "envelope.open.fill"
        case .customFields: return "list.bullet.rectangle.fill"
        case .reportCategories: return "tag.fill"
        case .telephonySettings: return "phone.connection.fill"
        case .callSettings: return "slider.horizontal.3"
        case .ivrSettings: return "globe"
        case .transcriptionSettings: return "text.word.spacing"
        case .spamSettings: return "shield.lefthalf.filled"
        case .systemHealth: return "heart.text.square.fill"
        }
    }
}

// MARK: - AdminViewModel

/// View model for admin management screens. Handles CRUD operations for
/// volunteers, bans, audit log, and invite codes.
///
/// `@MainActor` (#1920 audit): SwiftUI reads this `@Observable` state on the main thread,
/// so every write has to land there too. Unisolated, each `async` method ran on the global
/// executor under Swift 5.9 and wrote state from a GCD worker mid-render — the data race
/// Thread Sanitizer reported in #1918, #2049 and #1811. Network calls still suspend off the
/// main thread inside the API layer; only the state changes are pinned here.
@MainActor
@Observable
final class AdminViewModel {
    let apiService: APIService
    let cryptoService: CryptoService

    // MARK: - Users State

    /// All users/members from the server.
    var users: [ClientUser] = []

    /// Filtered users based on search text.
    var filteredUsers: [ClientUser] {
        if userSearchText.isEmpty {
            return users
        }
        let query = userSearchText.lowercased()
        return users.filter { user in
            (user.displayName?.lowercased().contains(query) ?? false)
                || user.pubkey.lowercased().contains(query)
                || user.role.lowercased().contains(query)
        }
    }

    /// Search text for user filtering.
    var userSearchText: String = ""

    /// The read of the browsed hub's members.
    private(set) var usersLoad = ScreenLoad()

    // MARK: - Member Management State (#4311)

    /// The roles an admin may give in the browsed hub: the deployment's and the hub's own
    /// that the hub's chain can grant, by name.
    var hubRoles: [DecryptedRole] = []

    /// The read of ``hubRoles``.
    var rolesLoad = ScreenLoad()

    /// What each member holds in the browsed hub, from the chain this device verified.
    var memberRoles: [String: Set<String>] = [:]

    /// Whether this device may sign role links in the browsed hub.
    var canManageRoles = false

    /// The hub ``memberRoles`` were read from.
    @ObservationIgnored var memberRolesHubId: String?

    /// The key rotation that followed taking a member's roles in a hub. A removal can finish
    /// after the admin has switched hubs, so each is kept under the hub it happened in.
    var keyRotation: [HubMember: KeyRotationState] = [:]

    /// The member a role change, removal or deactivation is running for.
    var busyMember: String?

    // MARK: - Ban List State

    /// All ban entries from the server.
    var bans: [BanListResponseBan] = []

    /// The read of the browsed hub's ban list.
    private(set) var bansLoad = ScreenLoad()

    /// Whether the add ban sheet is showing.
    var showAddBanSheet: Bool = false

    /// The hub the add ban sheet was opened in: the one its ban is sealed for and sent to.
    private var newBanHubId: String?

    /// Input for new ban identifier hash.
    var newBanPhone: String = ""

    /// Input for new ban reason. Sealed to the hub's admins before it is sent (#2191);
    /// a platform ban has no reason, so the platform sheet never reads this.
    var newBanReason: String = ""

    // MARK: - Audit Log State

    /// Audit log entries from the server.
    var auditEntries: [SharedEntry] = []

    /// Total count of audit entries for pagination.
    var auditTotal: Int = 0

    /// The read of the browsed hub's audit chain (its first page).
    private(set) var auditLoad = ScreenLoad()

    /// Whether more audit entries are loading (pagination).
    var isLoadingMoreAudit: Bool = false

    /// Whether there are more audit entries to load.
    var hasMoreAudit: Bool = true

    /// Current audit log page.
    private var auditPage: Int = 1
    private let auditPageSize: Int = 50

    // MARK: - Invites State

    /// All invite codes from the server.
    var invites: [Invite] = []

    /// The read of the invite list.
    private(set) var invitesLoad = ScreenLoad()

    /// Whether the create invite sheet is showing.
    var showCreateInviteSheet: Bool = false

    /// The roles the new invite grants, starting from the hub's defaults.
    var newInviteRoleIds: Set<String> = []

    /// Whether the admin has chosen: the hub's defaults never replace a choice.
    private var inviteRolesChosen = false

    /// Name of the person being invited (required by the server).
    var newInviteName: String = ""

    /// Phone number of the person being invited.
    var newInvitePhone: String = ""

    // MARK: - Custom Fields State

    /// All custom field definitions.
    var customFields: [ProtocolCustomFieldDefinition] = []

    /// The read of the custom fields, made under the browsed hub.
    private(set) var fieldsLoad = ScreenLoad()

    /// Whether the field editor sheet is showing.
    var showFieldEditor: Bool = false

    /// The field being edited (nil for create).
    var editingField: ProtocolCustomFieldDefinition?

    // MARK: - Report Categories State

    /// All report categories from the server.
    var reportCategories: [ReportCategory] = []

    /// The read of the report categories.
    private(set) var categoriesLoad = ScreenLoad()

    /// Whether the new category alert is showing.
    var showNewCategoryAlert: Bool = false

    /// Input for new category name.
    var newCategoryName: String = ""

    // MARK: - Telephony Settings State

    /// The telephony provider screen's editable state.
    ///
    /// Held as separate fields rather than as a generated `TelephonyProvider`
    /// because that struct's properties are `let` and because the read and the
    /// write use two different shapes: `GET /api/settings/telephony-provider`
    /// answers `telephonyProviderSchema` (`TelephonyProvider`), while the write
    /// is `POST /api/provider-setup/configure` taking
    /// `configureProviderRequestSchema` (`ConfigureProviderRequest`), which
    /// carries the credentials as a `[String: String]` so the server can
    /// encrypt them at rest. Both are converted at the wire boundary and
    /// neither is re-described here.
    ///
    /// This replaces a hand-written `TelephonySettings { provider, accountSid,
    /// authToken, phoneNumber }` sent to `GET`/`PUT /api/settings/telephony` —
    /// a path the server has never mounted, 404 on both verbs. See #1724.
    var telephonyProvider: SharedProviderType = .twilio
    var telephonyAccountSid: String = ""
    var telephonyAuthToken: String = ""
    var telephonyPhoneNumber: String = ""

    /// A save replaces every credential the hub has stored, and this form holds only Twilio's
    /// two. Any other provider, or one left blank, would be saved with credentials missing.
    var canSaveTelephony: Bool {
        telephonyProvider == .twilio
            && ![telephonyAccountSid, telephonyAuthToken].contains {
                $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            }
    }

    /// The read of the browsed hub's telephony provider.
    private(set) var telephonyLoad = ScreenLoad()

    /// Whether telephony settings are being saved.
    var isSavingTelephony: Bool = false

    // MARK: - Call Settings State

    /// The server's call settings are exactly two values, both in seconds and
    /// both clamped to 30...300 server-side — `callSettingsSchema` in
    /// `packages/protocol/schemas/settings.ts`, surfaced to Swift as the
    /// generated `CallSettings`. They are held here as two `Int`s because the
    /// generated struct's fields are `let` and optional: this is the screen's
    /// editable state, converted to and from `CallSettings` at the wire
    /// boundary and never a second description of the wire shape.
    ///
    /// They replace a hand-written `ClientCallSettings { ringTimeout,
    /// maxDuration, parallelRingCount }`, which named three settings the server
    /// has never had. `GET /api/settings/call` could not decode into it, so the
    /// screen showed hardcoded defaults behind an error banner, and the save
    /// went to `PUT /api/settings/call` — a route that does not exist, answering
    /// 404 on every attempt. See #1717.
    var queueTimeoutSeconds: Int = AdminViewModel.defaultQueueTimeoutSeconds
    var voicemailMaxSeconds: Int = AdminViewModel.defaultVoicemailMaxSeconds

    /// Shown when the server has not stored a value yet; the same defaults the
    /// server's own settings service falls back to.
    static let defaultQueueTimeoutSeconds = 90
    static let defaultVoicemailMaxSeconds = 120

    /// The range both sliders span, matching the server's clamp. A value
    /// outside it is rejected by `callSettingsSchema` before it is stored.
    static let callSecondsRange: ClosedRange<Double> = 30...300

    /// The read of the browsed hub's call settings.
    private(set) var callSettingsLoad = ScreenLoad()

    /// Whether call settings are being saved.
    var isSavingCallSettings: Bool = false

    // MARK: - IVR Languages State

    /// The IVR languages the hub offers, in the order callers hear them — which
    /// is the whole of `ivrLanguagesSchema` (`{ enabledLanguages: [String] }`,
    /// generated as `IvrLanguages`). Position is meaningful: it decides which
    /// keypad digit selects each language, and languages past position 8 move
    /// into a sub-menu.
    ///
    /// It replaces a `[String: Bool]` map, which lost that order entirely and
    /// which the route rejects outright: `PATCH /api/settings/ivr-languages`
    /// with `{"languages":{...}}` answers 400 `expected array, received
    /// undefined` at `enabledLanguages`. See #1724.
    var ivrEnabledLanguages: [String] = []

    /// The read of the browsed hub's IVR languages.
    private(set) var ivrLoad = ScreenLoad()

    /// Whether IVR languages are being saved.
    var isSavingIvrLanguages: Bool = false

    // MARK: - Transcription Settings State

    /// The two transcription settings the server has — `globalEnabled` and
    /// `allowUserOptOut` of `transcriptionSettingsSchema`, generated as
    /// `TranscriptionSettings`. They replace a hand-written `{ enabled,
    /// allowVolunteerOptOut }`, which the GET's response could not decode into.
    var transcriptionGlobalEnabled: Bool = false
    var transcriptionAllowUserOptOut: Bool = false

    /// The read of the transcription settings.
    private(set) var transcriptionLoad = ScreenLoad()

    /// Whether transcription settings are being saved.
    var isSavingTranscription: Bool = false

    // MARK: - Spam Settings State

    /// The four spam-mitigation settings the server has (`spamSettingsSchema`,
    /// generated as `SpamSettings`).
    ///
    /// They replace a hand-written `{ maxCallsPerHour, voiceCaptchaEnabled,
    /// knownNumberBypass }`: the rate limit is per *minute*, not per hour, there
    /// is a block duration the screen never offered, and the server has no
    /// known-number bypass at all — so that toggle controlled nothing, in
    /// either direction, and claimed to exempt callers from the CAPTCHA.
    var spamVoiceCaptchaEnabled: Bool = false
    var spamRateLimitEnabled: Bool = true
    var spamMaxCallsPerMinute: Int = AdminViewModel.defaultMaxCallsPerMinute
    var spamBlockDurationMinutes: Int = AdminViewModel.defaultBlockDurationMinutes

    /// Shown until the server answers; the same values its own defaults use.
    static let defaultMaxCallsPerMinute = 3
    static let defaultBlockDurationMinutes = 30

    /// The ranges `spamSettingsSchema` accepts. A value outside one is rejected
    /// by the validator before anything is stored.
    static let maxCallsPerMinuteRange = 1...100
    static let blockDurationMinutesRange = 1...1440

    /// The read of the browsed hub's spam settings.
    private(set) var spamLoad = ScreenLoad()

    /// Whether spam settings are being saved.
    var isSavingSpamSettings: Bool = false

    // MARK: - System Health State

    /// Current system health data.
    var systemHealth: SystemHealthResponse?

    /// The read of the system health report.
    private(set) var healthLoad = ScreenLoad()

    // MARK: - Erasure Queue State

    /// Pending erasure requests from the API.
    var erasureRequests: [SharedRequest] = []

    /// The read of the browsed hub's erasure queue.
    private(set) var erasureLoad = ScreenLoad()

    /// Filter for erasure queue (nil = all).
    var erasureStatusFilter: String?

    /// Whether the immediate erasure dialog is showing.
    var showImmediateErasureDialog: Bool = false

    /// Target user for immediate erasure.
    var immediateErasureTargetId: String?

    /// Justification text for immediate erasure.
    var immediateErasureJustification: String = ""

    // MARK: - Retention Settings State

    /// The retention windows of the hub ``retentionHubId`` names.
    var retentionSettings: [AppRetentionCategory] = []

    /// The hub the retention rows were read for: the only one they may be saved to.
    private(set) var retentionHubId: String?

    /// Numbers the retention loads: a request answered after a newer load began is dropped.
    @ObservationIgnored private var retentionGeneration = 0

    /// Whether retention settings are loading.
    var isLoadingRetention: Bool = false

    /// Whether retention settings are being saved.
    var isSavingRetention: Bool = false

    // MARK: - Platform Bans State

    /// Platform-scoped bans from the API.
    var platformBans: [PlatformBanListResponseBan] = []

    /// The read of the platform ban list.
    private(set) var platformBansLoad = ScreenLoad()

    /// Whether the add platform ban sheet is showing.
    var showAddPlatformBanSheet: Bool = false
    /// The number an admin types for a platform ban. Only its ban digest is ever sent (#2759).
    var newPlatformBanPhone: String = ""

    /// Search query for cross-hub ban search.
    var platformBanSearchQuery: String = ""

    /// Search results from cross-hub search.
    var platformBanSearchResults: [SearchBansResponseBan] = []

    // MARK: - Shared State

    /// Why the last action failed. Only actions write it: a list's failed read is in its
    /// ``ScreenLoad``, so re-reading a list never clears what an action just reported (#4310).
    var errorMessage: String?

    /// Success message for completed actions.
    var successMessage: String?

    // MARK: - Initialization

    init(apiService: APIService, cryptoService: CryptoService) {
        self.apiService = apiService
        self.cryptoService = cryptoService
    }

    // MARK: - Screen Phases

    var usersPhase: ListPhase { usersLoad.phase(isEmpty: users.isEmpty) }
    var bansPhase: ListPhase { bansLoad.phase(isEmpty: bans.isEmpty) }
    var auditPhase: ListPhase { auditLoad.phase(isEmpty: auditEntries.isEmpty) }
    var invitesPhase: ListPhase {
        invitesLoad.phase(isEmpty: invites.isEmpty && pendingReviews.isEmpty && pendingLoadError == nil)
    }
    var fieldsPhase: ListPhase { fieldsLoad.phase(isEmpty: customFields.isEmpty) }
    var categoriesPhase: ListPhase { categoriesLoad.phase(isEmpty: reportCategories.isEmpty) }
    var erasurePhase: ListPhase { erasureLoad.phase(isEmpty: erasureRequests.isEmpty) }
    var platformBansPhase: ListPhase { platformBansLoad.phase(isEmpty: platformBans.isEmpty) }

    /// Forgets what the last action reported, as a screen is opened.
    func clearActionMessages() {
        errorMessage = nil
        successMessage = nil
    }

    // MARK: - Reading and saving

    /// Runs one screen's read. A `hubOwned` read belongs to the browsed hub: on another hub
    /// `clear` drops what was held before anything is asked, and an answer for a hub no longer
    /// browsed, or overtaken by a newer read, is dropped.
    func read<Value>(
        _ load: ReferenceWritableKeyPath<AdminViewModel, ScreenLoad>,
        hubOwned: Bool = false,
        clear: () -> Void = {},
        fetch: () async throws -> Value,
        adopt: (Value) -> Void
    ) async {
        let (ticket, hubChanged) = self[keyPath: load].begin(hubId: hubOwned ? apiService.activeHubId : nil)
        if hubChanged {
            clearActionMessages()
            clear()
        }
        do {
            let value = try await fetch()
            guard !hubOwned || ticket.hubId == apiService.activeHubId,
                  self[keyPath: load].finish(ticket, failure: nil) else { return }
            adopt(value)
        } catch {
            guard !hubOwned || ticket.hubId == apiService.activeHubId else { return }
            _ = self[keyPath: load].finish(ticket, failure: error.localizedDescription)
        }
    }

    /// Saves a hub's settings form to the hub it was read from, and to nothing else: not to
    /// another hub, and never to the deployment default behind the unscoped route (#4309).
    private func saveHubSettings<Value>(
        _ load: KeyPath<AdminViewModel, ScreenLoad>,
        saving: ReferenceWritableKeyPath<AdminViewModel, Bool>,
        success: String,
        send: (_ hubId: String) async throws -> Value,
        adopt: (Value) -> Void
    ) async {
        errorMessage = nil
        successMessage = nil
        guard let hubId = self[keyPath: load].hubId, self[keyPath: load].isLoaded,
              hubId == apiService.activeHubId else {
            errorMessage = self[keyPath: load].failure
                ?? NSLocalizedString("contacts_error_title", comment: "Unable to Load")
            return
        }
        self[keyPath: saving] = true
        let result: Result<Value, Error>
        do {
            result = .success(try await send(hubId))
        } catch {
            result = .failure(error)
        }
        // Another hub's form is on screen: its own flags were reset when it was read.
        guard self[keyPath: load].hubId == hubId else { return }
        self[keyPath: saving] = false
        guard hubId == apiService.activeHubId else { return }
        switch result {
        case .success(let value):
            adopt(value)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            successMessage = success
        case .failure(let error):
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Users

    /// Load all users from the API.
    func loadUsers() async {
        await read(\.usersLoad, hubOwned: true, clear: { users = [] }, fetch: {
            // The browsed hub's members; no hub is no members.
            try await apiService.getHubOwned("/api/identity/members", as: UsersListResponse.self)
        }, adopt: { read in
            users = read.rows(\.members).sorted { lhs, rhs in
                // Admins first, then by display name
                if lhs.role != rhs.role {
                    return lhs.userRole == .admin
                }
                return (lhs.displayName ?? lhs.pubkey) < (rhs.displayName ?? rhs.pubkey)
            }
        })
    }

    /// The key fingerprint an admin compares with a member before signing their grants
    /// (#3971); `nil` for a listed key the crate refuses.
    func memberFingerprint(_ pubkey: String) -> String? {
        try? cryptoService.memberKeyFingerprint(signingPubkeyHex: pubkey)
    }

    // MARK: - Bans

    /// Open the add ban sheet for the browsed hub.
    func openAddBanSheet() {
        newBanHubId = apiService.activeHubId
        showAddBanSheet = true
    }

    /// Close the add ban sheet and forget what was typed in it.
    func closeAddBanSheet() {
        newBanPhone = ""
        newBanReason = ""
        newBanHubId = nil
        showAddBanSheet = false
    }

    /// Load the ban list from the API.
    func loadBans() async {
        await read(\.bansLoad, hubOwned: true, clear: {
            bans = []
            closeAddBanSheet()
        }, fetch: {
            try await apiService.request(
                method: "GET",
                path: apiService.activeHubPath("/api/bans")
            ) as BanListResponse
        }, adopt: { response in
            bans = response.bans.sorted { lhs, rhs in
                (lhs.bannedDate ?? Date.distantPast) > (rhs.bannedDate ?? Date.distantPast)
            }
        })
    }

    /// Add a new ban entry to the hub the sheet was opened in, which need not be the one browsed
    /// by the time the reason is sealed (#4309). The reason, when there is one, is sealed in Rust
    /// to this device and the hub's admins; the server only ever sees ciphertext (#2191).
    func addBan() async {
        let phone = newBanPhone.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !phone.isEmpty else {
            errorMessage = NSLocalizedString("admin_ban_hash_required", comment: "Identifier hash is required")
            return
        }

        errorMessage = nil
        successMessage = nil
        guard showAddBanSheet else { return }
        let openedIn = newBanHubId

        do {
            guard let hubId = openedIn else { throw APIError.noActiveHub }
            let apiService = self.apiService
            let sealed = try await BanReason.seal(newBanReason, crypto: cryptoService) {
                try await HubAdminReaders.resolve(apiService: apiService, hubId: hubId)
            }
            let request = CreateBanBody(encryptedReason: sealed, phone: phone)
            try await apiService.request(
                method: "POST",
                path: APIService.hubPath(hubId, "/api/bans"),
                wireBody: request
            )
            // The ban is the other hub's: nothing about it is said, or closed, under this one.
            guard hubId == apiService.activeHubId else { return }

            let generator = UINotificationFeedbackGenerator()
            generator.notificationOccurred(.success)

            closeAddBanSheet()
            successMessage = NSLocalizedString("admin_ban_added", comment: "Ban entry added")
            await loadBans()
        } catch {
            guard openedIn == apiService.activeHubId else { return }
            errorMessage = error.localizedDescription
        }
    }

    /// A ban's reason as this device can show it: the opened text, "encrypted" when no
    /// envelope on the ban is addressed to this device, `nil` when the ban has none.
    func reason(of ban: BanListResponseBan) -> OpenedShiftField? {
        BanReason.open(ban.encryptedReason, with: cryptoService)
    }

    /// Remove a ban entry. Needs the confirmation only its dialog mints (#2575).
    func removeBan(id: String, confirmed: DeletionConfirmed) async {
        guard confirmed.authorises(.ban, id) else {
            errorMessage = DeletionConfirmed.mismatchMessage
            return
        }
        errorMessage = nil
        successMessage = nil

        do {
            // The hub the row was read from.
            let hubId = try bansLoad.hubId ?? apiService.activeHubIdOrThrow()
            try await apiService.request(
                method: "DELETE",
                path: APIService.hubPath(hubId, "/api/bans/\(id)")
            )

            let generator = UINotificationFeedbackGenerator()
            generator.notificationOccurred(.success)

            successMessage = NSLocalizedString("admin_ban_removed", comment: "Ban entry removed")
            await loadBans()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Audit Log

    /// Load the first page of audit log entries.
    func loadAuditLog() async {
        await read(\.auditLoad, hubOwned: true, clear: {
            auditEntries = []
            auditTotal = 0
            hasMoreAudit = false
            isLoadingMoreAudit = false
        }, fetch: {
            // No hub is an empty chain — never the last hub's (#2461, #2478).
            try await apiService.getHubOwned("/api/audit?page=1&limit=\(auditPageSize)", as: AuditListResponse.self)
        }, adopt: { read in
            auditPage = 1
            auditEntries = read.rows(\.entries)
            auditTotal = read.response.map { Int($0.total) } ?? 0
            hasMoreAudit = auditEntries.count < auditTotal
        })
    }

    /// Load the next page of audit log entries.
    func loadMoreAuditEntries() async {
        guard !isLoadingMoreAudit, hasMoreAudit, let hubId = auditLoad.hubId else { return }
        isLoadingMoreAudit = true
        errorMessage = nil

        let nextPage = auditPage + 1

        do {
            let response: AuditListResponse = try await apiService.request(
                method: "GET",
                path: APIService.hubPath(hubId, "/api/audit") + "?page=\(nextPage)&limit=\(auditPageSize)"
            )
            // A page of the hub that was browsed, never appended to another's.
            guard hubId == auditLoad.hubId else { return }
            auditEntries.append(contentsOf: response.entries)
            auditPage = nextPage
            auditTotal = Int(response.total)
            hasMoreAudit = auditEntries.count < Int(response.total)
        } catch {
            guard hubId == auditLoad.hubId else { return }
            errorMessage = error.localizedDescription
        }

        isLoadingMoreAudit = false
    }

    // MARK: - Invites

    /// Load all invite codes from the API.
    func loadInvites() async {
        await read(\.invitesLoad, fetch: {
            // Not hp(): the server mounts invites at /api/invites only,
            // unscoped (#1701).
            try await apiService.request(method: "GET", path: "/api/invites") as InviteListResponse
        }, adopt: { response in
            invites = response.invites.sorted { lhs, rhs in
                (lhs.createdDate ?? Date.distantPast) > (rhs.createdDate ?? Date.distantPast)
            }
        })
    }

    // MARK: - Pending members (#3142)

    /// The people who redeemed an invite and wait for an admin: no device signs one in on
    /// its own (#3247). Decided from records this device verified in the crate.
    var pendingReviews: [AdminJobRunner.Review] = []

    /// The pubkey being approved or rejected, so its buttons disable.
    var pendingBusy: String?

    /// Set when approving or rejecting failed; the list shows it.
    var pendingError: String?

    /// Set when who is waiting could not be read or checked.
    var pendingLoadError: String?

    /// The hub ``pendingReviews`` were read from: the one they are decided in.
    private var pendingHubId: String?

    /// Reload the members awaiting a decision in the browsed hub.
    func loadPendingReviews() async {
        let hubId = apiService.activeHubId
        if hubId != pendingHubId {
            pendingHubId = hubId
            pendingReviews = []
            pendingError = nil
            pendingLoadError = nil
        }
        guard let hubChain = apiService.hubChain, let signer = cryptoService.signingPubkeyHex,
              let hubId else { return }
        do {
            guard case .verified = try await hubChain.load(hubId: hubId),
                  let verified = hubChain.verified(hubId: hubId),
                  (try? hubChain.managesRoles(verified.state, user: signer)) == true else {
                guard hubId == pendingHubId else { return }
                pendingReviews = []
                pendingLoadError = nil
                return
            }
            let reviews = try await AdminJobRunner.review(
                hubChain: hubChain, apiService: apiService, hubId: hubId
            )
            guard hubId == pendingHubId else { return }
            pendingReviews = reviews
            pendingLoadError = nil
        } catch {
            // Could not ask or check: keep what was shown, and say so.
            guard hubId == pendingHubId else { return }
            pendingLoadError = error.localizedDescription
        }
    }

    /// Approve a pending member: sign exactly the bundles the admin looked at.
    func approvePending(_ review: AdminJobRunner.Review) async {
        guard case .approval(let bundles) = review.decision,
              let hubChain = apiService.hubChain, let signer = cryptoService.signingPubkeyHex,
              let hubId = pendingHubId else { return }
        pendingBusy = review.member.pubkey
        pendingError = nil
        do {
            try await AdminJobRunner.approve(
                hubChain: hubChain, apiService: apiService, hubId: hubId, signer: signer,
                pubkey: review.member.pubkey, approved: bundles
            )
        } catch {
            pendingError = NSLocalizedString("hub_chain_pending_members_failed", comment: "Couldn't complete this. Try again.")
        }
        pendingBusy = nil
        await loadPendingReviews()
    }

    /// Reject a pending member: their invite is void and no admin device will sign them in.
    func rejectPending(_ review: AdminJobRunner.Review) async {
        guard let hubId = pendingHubId else { return }
        pendingBusy = review.member.pubkey
        pendingError = nil
        do {
            let (status, body) = try await apiService.rawRequest(
                method: "DELETE",
                path: APIService.hubPath(hubId, "/api/pending-members/\(review.member.pubkey)"),
                body: nil
            )
            guard status == 200 else { throw APIError.requestFailed(statusCode: status, body: body) }
        } catch {
            pendingError = NSLocalizedString("hub_chain_pending_members_failed", comment: "Couldn't complete this. Try again.")
        }
        pendingBusy = nil
        await loadPendingReviews()
    }

    /// The roles the hub template designates for a new member, chosen to begin with
    /// (#3142): the device signs them, so the server never fills one in.
    func loadInviteDefaults() async {
        // Nothing chosen for an earlier sheet, or another hub, is signed by this one.
        newInviteRoleIds = []
        inviteRolesChosen = false
        guard let hubId = apiService.activeHubId else { return }
        await loadHubRoles()
        do {
            let query = hubId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? hubId
            let defaults: InviteDefaultRolesResponse = try await apiService.request(
                method: "GET", path: "/api/invites/default-roles?hubId=\(query)"
            )
            // The admin may have chosen while the defaults were on their way.
            guard hubId == apiService.activeHubId, !inviteRolesChosen else { return }
            newInviteRoleIds = Set(defaults.roleIDS).intersection(hubRoles.map(\.id))
        } catch {
            guard hubId == apiService.activeHubId else { return }
            errorMessage = error.localizedDescription
        }
    }

    /// Choose a role for the new invite, or take it back.
    func toggleInviteRole(_ roleId: String) {
        inviteRolesChosen = true
        newInviteRoleIds.formSymmetricDifference([roleId])
    }

    /// Generate a new invite code.
    func createInvite() async {
        errorMessage = nil
        successMessage = nil

        do {
            // The server requires a name and phone and takes role IDs. The
            // route is not hub-scoped, so the hub travels in the body — without
            // it the server 400s once it has several hubs (#1037).
            // ...and it carries this device's verified anchor for the hub, after
            // the invite's bundles are defined on the chain (#3133, wire spec §5.7).
            guard let hubChain = apiService.hubChain else { throw HubChainService.ChainError.sealingStopped(hubId: "") }
            let hubId = try apiService.activeHubIdOrThrow()
            let roleIds = newInviteRoleIds.sorted()
            guard !roleIds.isEmpty else {
                errorMessage = NSLocalizedString("admin_invite_role_required", comment: "Choose at least one role")
                return
            }
            // ...and the invite is signed by this device (#3142): the crate signs
            // {hub, inviteCodeHash, bundles, anchor, inviter} under the code this
            // device chose, so a server can neither fabricate nor widen it.
            let signed = try await hubChain.signInvite(hubId: hubId, bundleIds: roleIds)
            let request = CreateInviteBody(
                anchor: signed.anchor,
                code: signed.code,
                hubID: hubId,
                inviterSignature: signed.signature,
                name: newInviteName.trimmingCharacters(in: .whitespacesAndNewlines),
                phone: newInvitePhone.trimmingCharacters(in: .whitespacesAndNewlines),
                roleIDS: roleIds
            )
            let _: CreateInviteResponse = try await apiService.request(
                method: "POST",
                path: "/api/invites",
                wireBody: request
            )

            let generator = UINotificationFeedbackGenerator()
            generator.notificationOccurred(.success)

            showCreateInviteSheet = false
            newInviteName = ""
            newInvitePhone = ""
            successMessage = NSLocalizedString("admin_invite_created", comment: "Invite code created")
            await loadInvites()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// The link an invite is shared as: the hub's own address, the code and an anchor, in
    /// the shape desktop copies. The anchor is this device's own verified head of the
    /// invite's hub, never the one the listing serves: the link is what tells the invitee
    /// which chain to trust. `nil` with no hub address, or no verified head for that hub.
    func inviteLink(for invite: Invite) -> String? {
        guard let url = apiService.baseURL, let hubId = invite.hubID,
              let head = try? apiService.hubChain?.anchor(hubId: hubId) else { return nil }
        return InviteCodeParser.link(
            code: invite.code, hubURL: url,
            anchor: InviteAnchor(hash: head.hash, hub: hubId, seq: head.seq)
        )
    }

    /// Revoke an unused invite: its link stops working. Needs the confirmation only its
    /// dialog mints (#2575).
    func revokeInvite(code: String, confirmed: DeletionConfirmed) async {
        guard confirmed.authorises(.invite, code) else {
            errorMessage = DeletionConfirmed.mismatchMessage
            return
        }
        errorMessage = nil
        successMessage = nil
        do {
            let encoded = code.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? code
            try await apiService.request(method: "DELETE", path: "/api/invites/\(encoded)")
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            successMessage = NSLocalizedString("users_invite_revoked", comment: "Invite revoked")
            await loadInvites()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Custom Fields

    /// Load custom field definitions from the API.
    func loadCustomFields() async {
        await read(\.fieldsLoad, hubOwned: true, clear: {
            customFields = []
            showFieldEditor = false
            editingField = nil
        }, fetch: {
            // Under the hub: a hub admin with no deployment role reads the fields there (#4309).
            try await apiService.request(
                method: "GET",
                path: apiService.activeHubPath("/api/settings/custom-fields?role=admin")
            ) as CustomFieldsListResponse
        }, adopt: { response in
            customFields = Self.ordered(response)
        })
    }

    private static func ordered(_ response: CustomFieldsListResponse) -> [ProtocolCustomFieldDefinition] {
        response.fields.sorted { $0.order < $1.order }
    }

    /// Applies one change to the deployment's field list and saves it. The custom fields are
    /// the deployment's, and `PUT` replaces them all, so the change is made to a fresh read of
    /// the route that is written: never to a list a hub's permissions filtered or a failed
    /// load left empty. What is on screen changes only once the server has accepted it.
    private func changeCustomFields(
        _ change: ([ProtocolCustomFieldDefinition]) -> [CustomFieldsBodyField]
    ) async -> Bool {
        errorMessage = nil
        successMessage = nil

        do {
            let stored = Self.ordered(try await apiService.request(
                method: "GET",
                path: "/api/settings/custom-fields"
            ) as CustomFieldsListResponse)
            // The answer is the list as stored, with the id of any new field.
            let saved = try await apiService.request(
                method: "PUT",
                path: "/api/settings/custom-fields",
                body: CustomFieldsBody(fields: change(stored))
            ) as CustomFieldsListResponse
            customFields = Self.ordered(saved)

            UINotificationFeedbackGenerator().notificationOccurred(.success)

            successMessage = NSLocalizedString("admin_fields_saved", comment: "Custom fields saved")
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    /// Add a field, or change `original`, then save. The edit is applied to the field as the
    /// server holds it now, so a setting changed elsewhere since it was opened stays. The
    /// editor stays open, with why, when the save fails.
    func saveField(_ edit: CustomFieldEdit, over original: ProtocolCustomFieldDefinition?) async {
        let saved = await changeCustomFields { stored in
            var fields = stored.map(\.bodyField)
            if let index = stored.firstIndex(where: { $0.id == original?.id }) {
                fields[index] = edit.bodyField(over: stored[index], position: index)
            } else {
                fields.append(edit.bodyField(over: original, position: fields.count))
            }
            return fields
        }
        guard saved else { return }
        showFieldEditor = false
        editingField = nil
    }

    /// Delete a field, then save. Needs the confirmation only its dialog mints (#2575).
    func deleteField(id: String, confirmed: DeletionConfirmed) async {
        guard confirmed.authorises(.customField, id) else {
            errorMessage = DeletionConfirmed.mismatchMessage
            return
        }
        _ = await changeCustomFields { stored in
            stored.filter { $0.id != id }.map(\.bodyField)
        }
    }

    // MARK: - Report Categories

    /// Load all report categories from the API.
    func loadReportCategories() async {
        await read(\.categoriesLoad, fetch: {
            try await apiService.request(method: "GET", path: "/api/settings/report-types") as ReportTypesResponse
        }, adopt: { response in
            reportCategories = response.reportTypes.sorted { lhs, rhs in
                lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
            }
        })
    }

    /// Create a new report category.
    func createReportCategory(name: String) async {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            errorMessage = NSLocalizedString(
                "admin_category_name_required",
                comment: "Category name is required"
            )
            return
        }

        errorMessage = nil
        successMessage = nil

        do {
            let request = CreateReportCategoryRequest(name: trimmed)
            try await apiService.request(
                method: "POST",
                path: "/api/settings/report-types",
                body: request
            )

            let generator = UINotificationFeedbackGenerator()
            generator.notificationOccurred(.success)

            newCategoryName = ""
            successMessage = NSLocalizedString(
                "admin_category_created",
                comment: "Report category created"
            )
            await loadReportCategories()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// Archive a report category (the server archives; it never removes the row). Needs the
    /// confirmation only its dialog mints (#2575).
    func deleteReportCategory(id: String, confirmed: DeletionConfirmed) async {
        guard confirmed.authorises(.reportCategory, id) else {
            errorMessage = DeletionConfirmed.mismatchMessage
            return
        }
        errorMessage = nil
        successMessage = nil

        do {
            try await apiService.request(
                method: "DELETE",
                path: "/api/settings/report-types/\(id)"
            )

            let generator = UINotificationFeedbackGenerator()
            generator.notificationOccurred(.success)

            successMessage = NSLocalizedString(
                "admin_category_deleted",
                comment: "Report category deleted"
            )
            await loadReportCategories()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Telephony Settings

    /// Load the browsed hub's telephony provider.
    ///
    /// `GET /api/hubs/{hubId}/settings/telephony-provider` — the hub's own provider, as the
    /// desktop client reads it. The unscoped route holds the deployment default.
    ///
    /// The response is `TelephonyProvider?`: the route answers a bare `null`
    /// when no provider has been configured yet, which is the empty form.
    func loadTelephonySettings() async {
        await read(\.telephonyLoad, hubOwned: true, clear: {
            apply(nil as TelephonyProvider?)
            isSavingTelephony = false
        }, fetch: {
            try await apiService.request(
                method: "GET",
                path: apiService.activeHubPath("/api/settings/telephony-provider")
            ) as TelephonyProvider?
        }, adopt: { stored in
            apply(stored)
        })
    }

    /// Save the hub's telephony provider.
    ///
    /// `POST /api/hubs/{hubId}/provider-setup/configure`, which is the only write path for a
    /// provider: `PATCH /api/settings/telephony-provider` exists but answers
    /// 400 `updateTelephonyProvider is deprecated — use POST
    /// /provider-setup/configure which encrypts credentials at rest`, so it is
    /// not an alternative. The credentials travel in the request's
    /// `credentials` map and the service encrypts them before storing.
    ///
    /// The route answers `{ ok: true }` rather than the stored provider, so the
    /// screen re-reads it and shows what the server actually holds — which for
    /// this screen is the only way to see that a credential was accepted.
    ///
    /// It replaces the whole stored set, so nothing is sent unless ``canSaveTelephony``.
    func saveTelephonySettings() async {
        guard canSaveTelephony else { return }
        let body = ConfigureProviderRequest(
            credentials: ["accountSid": telephonyAccountSid, "authToken": telephonyAuthToken],
            hubID: nil,
            phoneNumber: telephonyPhoneNumber.isEmpty ? nil : telephonyPhoneNumber,
            phoneNumbers: nil,
            provider: telephonyProvider
        )

        await saveHubSettings(
            \.telephonyLoad,
            saving: \.isSavingTelephony,
            success: NSLocalizedString("admin_telephony_saved", comment: "Telephony settings saved"),
            send: { hubId in
                let _: EmptyResponse = try await apiService.request(
                    method: "POST",
                    path: APIService.hubPath(hubId, "/api/provider-setup/configure"),
                    body: body
                )
                return try await apiService.request(
                    method: "GET",
                    path: APIService.hubPath(hubId, "/api/settings/telephony-provider")
                ) as TelephonyProvider?
            },
            adopt: { stored in
                apply(stored)
            }
        )
    }

    /// Adopt the server's copy of the provider configuration. `nil` means no
    /// provider is configured, which is the empty form.
    private func apply(_ provider: TelephonyProvider?) {
        guard let provider else {
            telephonyProvider = .twilio
            telephonyAccountSid = ""
            telephonyAuthToken = ""
            telephonyPhoneNumber = ""
            return
        }
        telephonyProvider = provider.type
        telephonyAccountSid = provider.accountSid ?? ""
        telephonyAuthToken = provider.authToken ?? ""
        telephonyPhoneNumber = provider.phoneNumber ?? ""
    }

    // MARK: - Call Settings

    /// Load the browsed hub's call settings.
    func loadCallSettings() async {
        await read(\.callSettingsLoad, hubOwned: true, clear: {
            queueTimeoutSeconds = Self.defaultQueueTimeoutSeconds
            voicemailMaxSeconds = Self.defaultVoicemailMaxSeconds
            isSavingCallSettings = false
        }, fetch: {
            try await apiService.request(
                method: "GET",
                path: apiService.activeHubPath("/api/settings/call")
            ) as CallSettings
        }, adopt: { settings in
            apply(settings)
        })
    }

    /// Save the hub's call settings.
    ///
    /// `PATCH`, which is the only write method the server mounts on this path
    /// (`settings.patch('/call', ...)`); the `PUT` this used to send answered
    /// 404, so no call setting entered from iOS was ever stored.
    ///
    /// The route answers with the stored settings after its own 30...300 clamp,
    /// so the response is applied back onto the sliders: what the screen shows
    /// afterwards is what the server actually holds, not what was requested.
    func saveCallSettings() async {
        let body = CallSettings(
            queueTimeoutSeconds: queueTimeoutSeconds,
            // nil is omitted from the PATCH body: this screen edits the two
            // timeouts only and must leave the hub's recording opt-in as it is.
            recordCalls: nil,
            voicemailMaxSeconds: voicemailMaxSeconds
        )
        await saveHubSettings(
            \.callSettingsLoad,
            saving: \.isSavingCallSettings,
            success: NSLocalizedString("admin_call_settings_saved", comment: "Call settings saved"),
            send: { hubId in
                try await apiService.request(
                    method: "PATCH",
                    path: APIService.hubPath(hubId, "/api/settings/call"),
                    body: body
                ) as CallSettings
            },
            adopt: { stored in
                apply(stored)
            }
        )
    }

    /// Adopt a server copy of the call settings, keeping the current value for
    /// any field the server has not stored.
    private func apply(_ settings: CallSettings) {
        queueTimeoutSeconds = settings.queueTimeoutSeconds ?? queueTimeoutSeconds
        voicemailMaxSeconds = settings.voicemailMaxSeconds ?? voicemailMaxSeconds
    }

    // MARK: - IVR Languages

    /// Load the hub's IVR languages.
    ///
    /// There is deliberately no local default on failure. The screen used to
    /// invent `{en, es}` whenever the load threw, so an admin looked at a list
    /// that said two languages were enabled while the server held ten — and
    /// saving from that view would have disabled the other eight.
    func loadIvrLanguages() async {
        await read(\.ivrLoad, hubOwned: true, clear: {
            ivrEnabledLanguages = []
            isSavingIvrLanguages = false
        }, fetch: {
            try await apiService.request(
                method: "GET",
                path: apiService.activeHubPath("/api/settings/ivr-languages")
            ) as IvrLanguages
        }, adopt: { stored in
            ivrEnabledLanguages = stored.enabledLanguages
        })
    }

    /// Enable or disable one IVR language.
    ///
    /// Enabling appends, so a newly enabled language takes the last keypad
    /// position instead of displacing the ones callers already know.
    func setIvrLanguage(_ code: String, enabled: Bool) {
        if enabled {
            guard !ivrEnabledLanguages.contains(code) else { return }
            ivrEnabledLanguages.append(code)
        } else {
            ivrEnabledLanguages.removeAll { $0 == code }
        }
    }

    /// Save the hub's IVR languages.
    ///
    /// `PATCH`, the only write method on this path; the `PUT` this used to send
    /// answered 404. The route validates the list against the configured
    /// provider's voice catalog and answers with what it stored, so the
    /// response is applied back onto the toggles.
    func saveIvrLanguages() async {
        let body = IvrLanguages(enabledLanguages: ivrEnabledLanguages)
        await saveHubSettings(
            \.ivrLoad,
            saving: \.isSavingIvrLanguages,
            success: NSLocalizedString("admin_ivr_saved", comment: "IVR language settings saved"),
            send: { hubId in
                try await apiService.request(
                    method: "PATCH",
                    path: APIService.hubPath(hubId, "/api/settings/ivr-languages"),
                    body: body
                ) as IvrLanguages
            },
            adopt: { stored in
                ivrEnabledLanguages = stored.enabledLanguages
            }
        )
    }

    /// Every locale a caller can be offered, with the language's own name —
    /// the `code`/`label` pairs of `LANGUAGES` in `packages/i18n/languages.ts`,
    /// which is the source of truth for which locales exist, and the same set
    /// the desktop IVR section lists.
    ///
    /// It was a 13-entry list with English exonyms ("Chinese", "Haitian
    /// Creole"), so nine shipped locales were unreachable from this screen and
    /// the nine that were reachable were named in a language the speaker may
    /// not read. Android keeps the same list in `SUPPORTED_LANGUAGES`
    /// (`ui/settings/SettingsScreen.kt`); neither is generated yet, which is
    /// tracked separately — the server still rejects a code outside
    /// `LANGUAGE_CODES`, so a drift here cannot store a language that does not
    /// exist.
    static let supportedLanguages: [(code: String, name: String)] = [
        ("en", "English"),
        ("es", "Español"),
        ("zh", "中文"),
        ("tl", "Tagalog"),
        ("vi", "Tiếng Việt"),
        ("ar", "العربية"),
        ("fr", "Français"),
        ("ht", "Kreyòl Ayisyen"),
        ("ko", "한국어"),
        ("ru", "Русский"),
        ("hi", "हिन्दी"),
        ("pt", "Português"),
        ("de", "Deutsch"),
        ("uk", "Українська"),
        ("fa", "فارسی"),
        ("tr", "Türkçe"),
        ("ku", "Kurdî"),
        ("so", "Soomaali"),
        ("am", "አማርኛ"),
        ("my", "မြန်မာ"),
        ("quc", "K'iche'"),
        ("mix", "Tu'un savi"),
    ]

    // MARK: - Transcription Settings

    /// Load transcription settings from the API. One setting for the whole deployment: the
    /// server mounts no hub route for it (#2367).
    func loadTranscriptionSettings() async {
        await read(\.transcriptionLoad, fetch: {
            try await apiService.request(method: "GET", path: "/api/settings/transcription") as TranscriptionSettings
        }, adopt: { stored in
            apply(stored)
        })
    }

    /// Save transcription settings.
    ///
    /// `PATCH`, the only write method the server mounts on this path; the `PUT`
    /// this used to send answered 404, so no transcription setting entered from
    /// iOS has ever been stored. The route answers with the stored settings and
    /// they are applied back onto the toggles.
    func saveTranscriptionSettings() async {
        isSavingTranscription = true
        errorMessage = nil
        successMessage = nil

        do {
            let stored: TranscriptionSettings = try await apiService.request(
                method: "PATCH",
                path: "/api/settings/transcription",
                body: TranscriptionSettings(
                    allowUserOptOut: transcriptionAllowUserOptOut,
                    globalEnabled: transcriptionGlobalEnabled
                )
            )
            apply(stored)

            let generator = UINotificationFeedbackGenerator()
            generator.notificationOccurred(.success)

            successMessage = NSLocalizedString(
                "admin_transcription_saved",
                comment: "Transcription settings saved"
            )
        } catch {
            errorMessage = error.localizedDescription
        }

        isSavingTranscription = false
    }

    /// Adopt a server copy of the transcription settings, keeping the current
    /// value for any field the server did not send.
    private func apply(_ settings: TranscriptionSettings) {
        transcriptionGlobalEnabled = settings.globalEnabled ?? transcriptionGlobalEnabled
        transcriptionAllowUserOptOut = settings.allowUserOptOut ?? transcriptionAllowUserOptOut
    }

    // MARK: - Spam Settings

    /// Load the browsed hub's spam settings.
    func loadSpamSettings() async {
        await read(\.spamLoad, hubOwned: true, clear: {
            spamVoiceCaptchaEnabled = false
            spamRateLimitEnabled = true
            spamMaxCallsPerMinute = Self.defaultMaxCallsPerMinute
            spamBlockDurationMinutes = Self.defaultBlockDurationMinutes
            isSavingSpamSettings = false
        }, fetch: {
            try await apiService.request(
                method: "GET",
                path: apiService.activeHubPath("/api/settings/spam")
            ) as SpamSettings
        }, adopt: { stored in
            apply(stored)
        })
    }

    /// Save the hub's spam settings.
    ///
    /// `PATCH`, the only write method the server mounts on this path; the `PUT`
    /// this used to send answered 404. The route answers with the stored
    /// settings and they are applied back onto the controls.
    func saveSpamSettings() async {
        let body = SpamSettingsPatch(
            blockDurationMinutes: spamBlockDurationMinutes,
            maxCallsPerMinute: spamMaxCallsPerMinute,
            overLimitAction: nil,
            rateLimitEnabled: spamRateLimitEnabled,
            voiceCAPTCHAEnabled: spamVoiceCaptchaEnabled
        )
        await saveHubSettings(
            \.spamLoad,
            saving: \.isSavingSpamSettings,
            success: NSLocalizedString("admin_spam_saved", comment: "Spam settings saved"),
            send: { hubId in
                try await apiService.request(
                    method: "PATCH",
                    path: APIService.hubPath(hubId, "/api/settings/spam"),
                    body: body
                ) as SpamSettings
            },
            adopt: { stored in
                apply(stored)
            }
        )
    }

    /// Adopt a server copy of the spam settings, keeping the current value for
    /// any field the server did not send.
    private func apply(_ settings: SpamSettings) {
        spamVoiceCaptchaEnabled = settings.voiceCAPTCHAEnabled ?? spamVoiceCaptchaEnabled
        spamRateLimitEnabled = settings.rateLimitEnabled ?? spamRateLimitEnabled
        spamMaxCallsPerMinute = settings.maxCallsPerMinute ?? spamMaxCallsPerMinute
        spamBlockDurationMinutes = settings.blockDurationMinutes ?? spamBlockDurationMinutes
    }

    // MARK: - System Health

    /// Load system health data from the API.
    func loadSystemHealth() async {
        await read(\.healthLoad, fetch: {
            try await apiService.request(method: "GET", path: "/api/system/health") as SystemHealthResponse
        }, adopt: { health in
            systemHealth = health
        })
    }

    // MARK: - Erasure Queue

    /// Load erasure requests from the API.
    func loadErasureRequests() async {
        await read(\.erasureLoad, hubOwned: true, clear: { erasureRequests = [] }, fetch: {
            var path = apiService.hp("/api/erasure/requests")
            if let filter = erasureStatusFilter {
                path += "?status=\(filter)"
            }
            return try await apiService.request(method: "GET", path: path) as ErasureRequestListResponse
        }, adopt: { response in
            erasureRequests = response.requests.sorted {
                (DateFormatting.parseISO($0.requestedAt) ?? .distantPast)
                    > (DateFormatting.parseISO($1.requestedAt) ?? .distantPast)
            }
        })
    }

    /// Execute immediate erasure for a user.
    func executeImmediateErasure(userId: String, justification: String) async {
        errorMessage = nil
        successMessage = nil

        do {
            let body = ImmediateErasureRequest(justification: justification)
            try await apiService.request(
                method: "POST",
                path: apiService.hp("/api/erasure/\(userId)"),
                body: body
            )

            let generator = UINotificationFeedbackGenerator()
            generator.notificationOccurred(.success)

            immediateErasureTargetId = nil
            immediateErasureJustification = ""
            showImmediateErasureDialog = false
            successMessage = NSLocalizedString("erasure_status_completed", comment: "Erasure completed")
            await loadErasureRequests()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// Trigger remote device wipe for a specific device.
    func remoteWipeDevice(userId: String, devicePubkey: String) async {
        errorMessage = nil
        successMessage = nil

        do {
            try await apiService.request(
                method: "POST",
                path: apiService.hp("/api/erasure/\(userId)/wipe-device/\(devicePubkey)")
            )

            let generator = UINotificationFeedbackGenerator()
            generator.notificationOccurred(.success)

            successMessage = NSLocalizedString("device_wipe_wipe_complete", comment: "Device wipe sent")
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Retention Settings

    /// A load or a save in flight replaces the rows with its answer, over anything typed meanwhile.
    var canEditRetention: Bool { !isLoadingRetention && !isSavingRetention }

    /// Something changed, every field is a number, the rows are at rest, and they are
    /// the browsed hub's.
    var canSaveRetention: Bool {
        canEditRetention
            && retentionHubId != nil && retentionHubId == apiService.activeHubId
            && retentionSettings.allSatisfy { $0.days != nil }
            && retentionSettings.contains { $0.isChanged }
    }

    /// Load the browsed hub's retention settings.
    func loadRetentionSettings() async {
        let hubId = apiService.activeHubId
        if hubId != retentionHubId {
            // Another hub is browsed: nothing held for the last one stays on screen.
            retentionHubId = hubId
            retentionSettings = []
            isSavingRetention = false
            successMessage = nil
        } else if isSavingRetention {
            // The save's own answer is this hub's newer state.
            return
        }
        retentionGeneration += 1
        let generation = retentionGeneration
        isLoadingRetention = true
        errorMessage = nil

        do {
            let response: RetentionSettingsResponse = try await apiService.request(
                method: "GET",
                path: apiService.activeHubPath("/api/retention")
            )
            guard generation == retentionGeneration else { return }
            isLoadingRetention = false
            guard hubId == apiService.activeHubId else { return }
            retentionSettings = AppRetentionCategory.rows(response)
        } catch {
            guard generation == retentionGeneration else { return }
            isLoadingRetention = false
            guard hubId == apiService.activeHubId else { return }
            // A failed read leaves no rows: the screen must not offer to save stale ones.
            retentionSettings = []
            errorMessage = error.localizedDescription
        }
    }

    /// Send the changed windows to the hub they were read from. Only the changed ones, so a
    /// category this admin did not touch keeps whatever another admin has set since.
    func saveRetentionSettings() async {
        guard canSaveRetention, let hubId = retentionHubId else { return }
        let generation = retentionGeneration
        let body = UpdateRetentionBody(settings: retentionSettings.filter { $0.isChanged }.compactMap { row in
            row.days.map { UpdateRetentionBodySetting(category: row.category, retentionDays: $0) }
        })
        isSavingRetention = true
        errorMessage = nil
        successMessage = nil

        do {
            let saved: RetentionSettingsResponse = try await apiService.request(
                method: "PATCH",
                path: APIService.hubPath(hubId, "/api/retention"),
                wireBody: body
            )
            guard generation == retentionGeneration else { return }
            isSavingRetention = false
            guard hubId == apiService.activeHubId else { return }
            retentionSettings = AppRetentionCategory.rows(saved)

            let generator = UINotificationFeedbackGenerator()
            generator.notificationOccurred(.success)

            successMessage = NSLocalizedString("retention_saved", comment: "Retention settings saved")
        } catch {
            guard generation == retentionGeneration else { return }
            // Only a 4xx says nothing was written. With no answer, or a server error, the hub
            // may hold the new windows, so the screen reads what it holds.
            var held: [AppRetentionCategory]?
            if !Self.isRefusal(error), hubId == apiService.activeHubId {
                held = await retentionRows(of: hubId)
                guard generation == retentionGeneration else { return }
            }
            isSavingRetention = false
            guard hubId == apiService.activeHubId else { return }
            if let held { retentionSettings = held }
            errorMessage = error.localizedDescription
        }
    }

    private static func isRefusal(_ error: Error) -> Bool {
        guard case APIError.requestFailed(let status, _) = error else { return false }
        return (400..<500).contains(status)
    }

    /// The hub's windows, or no rows when they cannot be read: none on screen that could be wrong.
    private func retentionRows(of hubId: String) async -> [AppRetentionCategory] {
        do {
            let response: RetentionSettingsResponse = try await apiService.request(
                method: "GET",
                path: APIService.hubPath(hubId, "/api/retention")
            )
            return AppRetentionCategory.rows(response)
        } catch {
            return []
        }
    }

    // MARK: - Platform Bans

    /// Load platform-scoped bans.
    func loadPlatformBans() async {
        await read(\.platformBansLoad, fetch: {
            try await apiService.request(method: "GET", path: "/api/admin/bans") as PlatformBanListResponse
        }, adopt: { response in
            platformBans = response.bans.sorted {
                ($0.bannedDate ?? Date.distantPast) > ($1.bannedDate ?? Date.distantPast)
            }
        })
    }

    /// The server's evaluation did not cover what was asked: an element per number, a hub and the platform.
    enum PlatformBanDigestError: LocalizedError {
        case incompleteEvaluation

        var errorDescription: String? {
            NSLocalizedString("error_boundary_title", comment: "Something went wrong")
        }
    }

    // A platform ban never carries the number (#2759). The number is blinded in the crate, the
    // server evaluates the blinded element under the scope's ban key without learning it, and
    // the crate finalizes the answer into the number's ban digest — the value the server
    // matches an inbound call against (`packages/crypto/src/ban_digest.rs`).

    /// The platform ban digest of one typed E.164 number.
    private func platformBanDigest(phone: String) async throws -> String {
        let blind = try cryptoService.banDigestBlind(phone: phone)
        let response: BanDigestEvaluateResponse = try await apiService.request(
            method: "POST",
            path: "/api/admin/bans/evaluate",
            wireBody: BanDigestEvaluateBody(blindedElements: [blind.blindedElementHex])
        )
        guard response.evaluatedElements.count == 1, let evaluated = response.evaluatedElements.first else {
            throw PlatformBanDigestError.incompleteEvaluation
        }
        return try cryptoService.banDigestFinalize(
            phone: phone, blindHex: blind.blindHex, evaluatedElementHex: evaluated
        )
    }

    /// A typed number's ban digest under every scope (`hubID == nil` = the platform).
    private func banLookups(phone: String) async throws -> [BanLookup] {
        let blind = try cryptoService.banDigestBlind(phone: phone)
        let response: SearchBansEvaluateResponse = try await apiService.request(
            method: "POST",
            path: "/api/admin/bans/search/evaluate",
            wireBody: SearchBansEvaluateBody(blindedElement: blind.blindedElementHex)
        )
        return try response.evaluations.map { evaluation in
            let phoneHash = try cryptoService.banDigestFinalize(
                phone: phone, blindHex: blind.blindHex, evaluatedElementHex: evaluation.evaluatedElement
            )
            return BanLookup(hubID: evaluation.hubID, phoneHash: phoneHash)
        }
    }

    /// Create a platform-scoped ban from a typed number, sending only its digest.
    func addPlatformBan() async {
        let phone = newPlatformBanPhone.trimmingCharacters(in: .whitespacesAndNewlines)
        guard phone.range(of: #"^\+\d{7,15}$"#, options: .regularExpression) != nil else {
            errorMessage = NSLocalizedString("users_invalid_phone", comment: "Invalid phone number. Use E.164 format")
            return
        }

        errorMessage = nil
        successMessage = nil

        do {
            let phoneHash = try await platformBanDigest(phone: phone)
            // A platform ban has no reader set to seal a reason to, so it carries none.
            let body = CreatePlatformBanBody(phoneHash: phoneHash)
            try await apiService.request(
                method: "POST",
                path: "/api/admin/bans",
                wireBody: body
            )

            let generator = UINotificationFeedbackGenerator()
            generator.notificationOccurred(.success)

            newPlatformBanPhone = ""
            showAddPlatformBanSheet = false
            successMessage = NSLocalizedString("admin_ban_added", comment: "Ban entry added")
            await loadPlatformBans()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// Remove a platform-scoped ban. Needs the confirmation only its dialog mints (#2575).
    func removePlatformBan(id: String, confirmed: DeletionConfirmed) async {
        guard confirmed.authorises(.platformBan, id) else {
            errorMessage = DeletionConfirmed.mismatchMessage
            return
        }
        errorMessage = nil
        successMessage = nil

        do {
            try await apiService.request(
                method: "DELETE",
                path: "/api/admin/bans/\(id)"
            )

            let generator = UINotificationFeedbackGenerator()
            generator.notificationOccurred(.success)

            successMessage = NSLocalizedString("admin_ban_removed", comment: "Ban entry removed")
            await loadPlatformBans()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// Search every hub's and the platform's bans for a typed number, by its per-scope digests.
    func searchPlatformBans() async {
        let phone = platformBanSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !phone.isEmpty else { return }

        errorMessage = nil

        do {
            let lookups = try await banLookups(phone: phone)
            let response: SearchBansResponse = try await apiService.request(
                method: "POST",
                path: "/api/admin/bans/search",
                wireBody: SearchBansBody(lookups: lookups)
            )
            platformBanSearchResults = response.bans
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// Promote a hub-scoped ban to platform scope.
    ///
    /// The number is entered again and digested under both the source hub's key and the
    /// platform's (`banLookups`): `POST /api/admin/bans/promote` checks the hub digest against
    /// the stored hub ban, so a mistyped number cannot ban someone else, and stores the
    /// platform digest. The number itself is never sent. Body is the generated `PromoteBanBody`.
    ///
    /// `GET /api/hubs/{id}/bans` does not return a ban `id`, so the id and its hub come from a
    /// platform search result for the number the admin just typed (`SearchBansResponseBan`),
    /// and the same number is passed here. Covered by `AdminViewModelPromoteBanTests`.
    func promoteBanToPlatform(banId: String, sourceHubId: String, phone: String) async {
        errorMessage = nil
        successMessage = nil

        do {
            let lookups = try await banLookups(phone: phone.trimmingCharacters(in: .whitespacesAndNewlines))
            guard let source = lookups.first(where: { $0.hubID == sourceHubId }),
                  let platform = lookups.first(where: { $0.hubID == nil }) else {
                throw PlatformBanDigestError.incompleteEvaluation
            }
            try await apiService.request(
                method: "POST",
                path: "/api/admin/bans/promote",
                wireBody: PromoteBanBody(
                    banID: banId, phoneHash: platform.phoneHash, sourcePhoneHash: source.phoneHash
                )
            )

            let generator = UINotificationFeedbackGenerator()
            generator.notificationOccurred(.success)

            successMessage = NSLocalizedString("platform_bans_promote_button", comment: "Promoted to platform ban")
            await loadPlatformBans()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

// MARK: - Erasure Models
// Erasure requests decode to generated `SharedRequest`; the queue response is
// generated `ErasureRequestListResponse`
// (packages/protocol/schemas/erasure.ts).

extension SharedRequest: Identifiable {}

struct ImmediateErasureRequest: Codable, Sendable {
    let justification: String
}

// MARK: - Retention Models

/// One retention window of the browsed hub.
struct AppRetentionCategory: Identifiable, Sendable {
    var id: String { category.rawValue }
    let category: SharedRetentionFloorsResponseCategory
    let categoryDisplay: String
    /// What the hub holds.
    let storedDays: Int
    /// What the field holds: the only thing a save reads.
    var daysText: String

    /// Nil while the field is not a whole number. A number pad types the region's own digits,
    /// which `Int(_:)` alone does not read.
    var days: Int? {
        Int(daysText.map { character in character.wholeNumberValue.map { "\($0)" } ?? String(character) }.joined())
    }
    var isChanged: Bool { days.map { $0 != storedDays } ?? false }

    /// The screen's rows for what a hub holds, in an order a save does not reshuffle.
    static func rows(_ response: RetentionSettingsResponse) -> [AppRetentionCategory] {
        response.settings.compactMap { setting in
            hubDisplayName(setting.category).map {
                AppRetentionCategory(
                    category: setting.category,
                    categoryDisplay: $0,
                    storedDays: setting.retentionDays,
                    daysText: String(setting.retentionDays)
                )
            }
        }
        .sorted { $0.id < $1.id }
    }

    /// The display name of a category a hub admin sets. Nil for the two whose rows belong to a
    /// user rather than a hub: only the platform operator sets their window, the purge ignores
    /// the hub's rows for them, and the server refuses a save naming either
    /// (`HUBLESS_CATEGORIES`, `apps/worker/services/retention.ts`).
    private static func hubDisplayName(_ category: SharedRetentionFloorsResponseCategory) -> String? {
        switch category {
        case .callRecords: return NSLocalizedString("retention_category_call_records", comment: "Call Records")
        case .notes: return NSLocalizedString("retention_category_notes", comment: "Notes")
        case .messages: return NSLocalizedString("retention_category_messages", comment: "Messages")
        case .auditLog: return NSLocalizedString("retention_category_audit_log", comment: "Audit Log")
        case .records: return NSLocalizedString("retention_category_records", comment: "Case Records and Contacts")
        case .identities: return NSLocalizedString("retention_category_identities", comment: "Subscriber Identities")
        case .bans: return NSLocalizedString("retention_category_bans", comment: "Bans")
        case .broadcasts: return NSLocalizedString("retention_category_broadcasts", comment: "Broadcasts")
        case .scheduling: return NSLocalizedString("retention_category_scheduling", comment: "Scheduling")
        case .security, .devices: return nil
        }
    }
}

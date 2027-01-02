package org.llamenos.hotline.ui.admin

import androidx.annotation.StringRes
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.api.HubMembershipPendingException
import org.llamenos.hotline.api.NoActiveHubException
import org.llamenos.protocol.AdminErasureBody
import org.llamenos.protocol.SharedEntry
import org.llamenos.hotline.model.AuditLogResponse
import org.llamenos.hotline.model.BanEntry
import org.llamenos.hotline.model.BanListResponse
import org.llamenos.hotline.model.BulkBanRequest
import org.llamenos.hotline.model.CallSettings
import org.llamenos.hotline.model.CreateInviteResponse
import org.llamenos.hotline.model.CreateReportCategoryRequest
import org.llamenos.hotline.model.CreateUserRequest
import org.llamenos.hotline.model.CreateUserResponse
import org.llamenos.hotline.model.CustomFieldDef
import org.llamenos.hotline.model.CustomFieldEdit
import org.llamenos.hotline.model.toBodyField
import org.llamenos.protocol.CustomFieldsBody
import org.llamenos.protocol.CustomFieldsBodyField
import org.llamenos.hotline.model.CustomFieldsResponse
import org.llamenos.hotline.model.Invite
import org.llamenos.hotline.model.InviteCodeParser
import org.llamenos.hotline.model.InvitesListResponse
import org.llamenos.hotline.R
import org.llamenos.hotline.model.IvrLanguages
import org.llamenos.hotline.model.ShiftResponse
import org.llamenos.hotline.model.ShiftsListResponse
import org.llamenos.protocol.CreateInviteBody
import org.llamenos.protocol.RetentionSettingsResponse
import org.llamenos.protocol.SharedRetentionFloorsResponseCategory
import org.llamenos.protocol.UpdateRetentionBody
import org.llamenos.protocol.UpdateRetentionBodySetting
import org.llamenos.protocol.CreateShiftBody
import org.llamenos.protocol.FallbackGroup
import org.llamenos.protocol.UpdateShiftBody
import org.llamenos.hotline.model.ReportCategory
import org.llamenos.hotline.model.ReportTypesResponse
import org.llamenos.hotline.model.SpamSettings
import org.llamenos.protocol.ErasureRequestListResponse
import org.llamenos.protocol.SealedShiftField
import org.llamenos.protocol.SpamSettingsPatch
import org.llamenos.hotline.model.SystemHealth
import org.llamenos.hotline.model.ConfigureProviderRequest
import org.llamenos.hotline.model.TelephonyProviderConfig
import org.llamenos.hotline.model.TelephonyProviderType
import org.llamenos.hotline.model.TranscriptionSettings
import org.llamenos.protocol.CreateBanBody
import org.llamenos.protocol.PromoteBanBody
import org.llamenos.protocol.BanDigestEvaluateBody
import org.llamenos.protocol.BanDigestEvaluateResponse
import org.llamenos.protocol.BanLookup
import org.llamenos.protocol.CreatePlatformBanBody
import org.llamenos.protocol.PlatformBanListResponse
import org.llamenos.protocol.PlatformBanListResponseBan
import org.llamenos.protocol.SearchBansBody
import org.llamenos.protocol.SearchBansEvaluateBody
import org.llamenos.protocol.SearchBansEvaluateResponse
import org.llamenos.protocol.SearchBansResponse
import org.llamenos.protocol.SearchBansResponseBan
import org.llamenos.hotline.api.SessionState
import org.llamenos.hotline.crypto.BanReason
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.OpenedBanReason
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.hotline.hub.InviteSigner
import org.llamenos.hotline.hub.MemberBundlesWriter
import org.llamenos.hotline.hub.launchOnBrowsingChange
import org.llamenos.hotline.model.Member
import org.llamenos.hotline.model.MemberDirectory
import javax.inject.Inject

/**
 * Admin panel tab indices for the TabRow.
 */
enum class AdminTab {
    VOLUNTEERS,
    BANS,
    AUDIT,
    INVITES,
    FIELDS,
    SCHEMA,
    SHIFTS,
    SETTINGS,
    SYSTEM_HEALTH,
}

data class ErasureRequestEntry(
    val id: String,
    val userId: String,
    val status: String,
    val requestedAt: String?,
    val executeAt: String?,
    val requestedBy: String?,
    val justification: String?,
    val emergencyOverride: Boolean = false,
)

/** One retention window of the browsed hub. */
data class RetentionCategoryEntry(
    val category: SharedRetentionFloorsResponseCategory,
    /** The display name's resource. */
    @StringRes val labelRes: Int,
    /** What the hub holds. */
    val storedDays: Int,
    /** What the field holds: the only thing a save reads. */
    val daysText: String = storedDays.toString(),
) {
    /** Null while the field is not a whole number. */
    val days: Int? get() = daysText.toIntOrNull()
    val isChanged: Boolean get() = days != null && days != storedDays
}

/**
 * The display name of a category a hub admin sets. Null for the two whose rows belong to a
 * user rather than a hub: only the platform operator sets their window, the purge ignores the
 * hub's rows for them, and the server refuses a save naming either (`HUBLESS_CATEGORIES`,
 * `apps/worker/services/retention.ts`).
 */
@StringRes
private fun SharedRetentionFloorsResponseCategory.hubLabelRes(): Int? = when (this) {
    SharedRetentionFloorsResponseCategory.CallRecords -> R.string.retention_category_call_records
    SharedRetentionFloorsResponseCategory.Notes -> R.string.retention_category_notes
    SharedRetentionFloorsResponseCategory.Messages -> R.string.retention_category_messages
    SharedRetentionFloorsResponseCategory.AuditLog -> R.string.retention_category_audit_log
    SharedRetentionFloorsResponseCategory.Records -> R.string.retention_category_records
    SharedRetentionFloorsResponseCategory.Identities -> R.string.retention_category_identities
    SharedRetentionFloorsResponseCategory.Bans -> R.string.retention_category_bans
    SharedRetentionFloorsResponseCategory.Broadcasts -> R.string.retention_category_broadcasts
    SharedRetentionFloorsResponseCategory.Scheduling -> R.string.retention_category_scheduling
    SharedRetentionFloorsResponseCategory.Security,
    SharedRetentionFloorsResponseCategory.Devices,
    -> null
}

/** The rows of the screen, in an order a save does not reshuffle. */
private fun RetentionSettingsResponse.toEntries(): List<RetentionCategoryEntry> =
    settings.mapNotNull { setting ->
        setting.category.hubLabelRes()?.let { RetentionCategoryEntry(setting.category, it, setting.retentionDays) }
    }.sortedBy { it.category.value }

/**
 * Defaults and ranges for the settings the server really has, mirroring the
 * fallbacks and the clamps in `packages/protocol/schemas/settings.ts` and
 * `apps/worker/services/settings.ts`. A value outside one of these ranges is
 * rejected by the validator before anything is stored.
 */
const val DEFAULT_QUEUE_TIMEOUT_SECONDS = 90
const val DEFAULT_VOICEMAIL_MAX_SECONDS = 120
const val DEFAULT_MAX_CALLS_PER_MINUTE = 3
const val DEFAULT_BLOCK_DURATION_MINUTES = 30

/** `callSettingsSchema`: both values are `.int().min(30).max(300)`. */
val CALL_SECONDS_RANGE = 30..300

/** `spamSettingsSchema`: `maxCallsPerMinute` is `.min(1).max(100)`. */
val MAX_CALLS_PER_MINUTE_RANGE = 1..100

/** `spamSettingsSchema`: `blockDurationMinutes` is `.min(1).max(1440)`. */
val BLOCK_DURATION_MINUTES_RANGE = 1..1440

data class AdminUiState(
    val selectedTab: AdminTab = AdminTab.VOLUNTEERS,
    val selectedAdminSection: String = "location-lookup",

    // Users
    val volunteers: List<Member> = emptyList(),
    val isLoadingVolunteers: Boolean = false,
    val volunteersError: String? = null,
    /** Groups the last removal could not re-key in the same action (#2961). */
    val rotationPendingGroups: Int = 0,
    val volunteerSearchQuery: String = "",
    val showAddVolunteerDialog: Boolean = false,
    val createdVolunteerDeviceKey: String? = null,
    val showDeleteVolunteerDialog: String? = null, // user ID to delete

    // Ban list
    val bans: List<BanEntry> = emptyList(),
    /** Each ban's reason as this device opened it, by `phoneHash` (#2191); a ban with none has no entry. */
    val banReasons: Map<String, OpenedBanReason> = emptyMap(),
    val isLoadingBans: Boolean = false,
    val bansError: String? = null,
    val showAddBanDialog: Boolean = false,
    val showBulkImportDialog: Boolean = false,
    /** The hub the open add or import dialog was opened in: the one its bans are sealed for and sent to. */
    val banDialogHubId: String? = null,

    // Audit log
    val auditEntries: List<SharedEntry> = emptyList(),
    val isLoadingAudit: Boolean = false,
    val auditError: String? = null,
    val auditPage: Int = 1,
    val auditTotal: Int = 0,
    val hasMoreAuditPages: Boolean = false,
    val auditSearchQuery: String = "",
    val auditEventFilter: String = "all",

    // Invites
    val invites: List<Invite> = emptyList(),
    val isLoadingInvites: Boolean = false,
    val invitesError: String? = null,
    val showCreateInviteDialog: Boolean = false,
    val createdInviteCode: String? = null,
    val createdInviteLink: String? = null,
    /** The link each listed invite is shared as, by code. */
    val inviteLinks: Map<String, String> = emptyMap(),

    // Custom fields
    val customFields: List<CustomFieldDef> = emptyList(),
    val isLoadingFields: Boolean = false,
    val fieldsError: String? = null,
    /** The last save or delete of the field definitions was accepted by the server. */
    val fieldsSaved: Boolean = false,
    val showCreateFieldDialog: Boolean = false,
    val editingField: CustomFieldDef? = null,

    // Admin shifts
    val adminShifts: List<ShiftResponse> = emptyList(),
    val isLoadingAdminShifts: Boolean = false,
    val adminShiftsError: String? = null,
    val showCreateShiftDialog: Boolean = false,
    val editingShift: ShiftResponse? = null,

    // Fallback ring group: who is rung when no shift is scheduled. [fallbackPubkeys] is null
    // until the server has said who is in it — an empty list means it said "nobody".
    val fallbackPubkeys: List<String>? = null,
    val fallbackCandidates: List<Member> = emptyList(),
    val fallbackError: String? = null,
    val showFallbackDialog: Boolean = false,
    val isSavingFallback: Boolean = false,

    // Admin settings (transcription) — `globalEnabled` / `allowUserOptOut` of
    // `transcriptionSettingsSchema`, which is the whole of what the server has.
    val transcriptionEnabled: Boolean = false,
    val transcriptionOptOut: Boolean = false,
    val isLoadingSettings: Boolean = false,
    val settingsError: String? = null,

    // Report categories
    val reportCategories: List<ReportCategory> = emptyList(),
    val isLoadingCategories: Boolean = false,
    val categoriesError: String? = null,
    val showAddCategoryDialog: Boolean = false,

    // Telephony settings. The screen's editable state, converted to and from
    // `TelephonyProviderConfig` (read) and `ConfigureProviderRequest` (write)
    // at the wire boundary — two different shapes, so neither is re-described
    // here. `telephonyProvider` is the generated enum, so the picker offers
    // exactly the eight providers the server accepts rather than five.
    val telephonyProvider: TelephonyProviderType = TelephonyProviderType.Twilio,
    val telephonyAccountSid: String = "",
    val telephonyAuthToken: String = "",
    val telephonyPhoneNumber: String = "",
    val isLoadingTelephony: Boolean = false,
    val telephonyHubId: String? = null,
    val telephonyError: String? = null,

    // Call settings — the two the server has (`callSettingsSchema`), both in
    // seconds and both clamped to 30...300 server-side. They replace a ring
    // timeout, a maximum call duration and a parallel ring count: three
    // settings with no server field, no storage and no effect.
    val queueTimeoutSeconds: Int = DEFAULT_QUEUE_TIMEOUT_SECONDS,
    val voicemailMaxSeconds: Int = DEFAULT_VOICEMAIL_MAX_SECONDS,
    val isLoadingCallSettings: Boolean = false,
    val callSettingsHubId: String? = null,
    val callSettingsError: String? = null,

    // IVR languages, in the order callers hear them — position decides the
    // keypad digit, which a Map<String, Boolean> could not express.
    val ivrEnabledLanguages: List<String> = emptyList(),
    val isLoadingIvrLanguages: Boolean = false,
    val ivrHubId: String? = null,
    val ivrLanguagesError: String? = null,

    // Spam settings — the four of `spamSettingsSchema`. The rate limit is per
    // MINUTE (it was labelled per hour), the block duration was never offered,
    // and the known-number bypass the screen showed does not exist server-side:
    // it promised to exempt repeat callers from the CAPTCHA and did nothing.
    val voiceCaptchaEnabled: Boolean = false,
    val rateLimitEnabled: Boolean = true,
    val maxCallsPerMinute: Int = DEFAULT_MAX_CALLS_PER_MINUTE,
    val blockDurationMinutes: Int = DEFAULT_BLOCK_DURATION_MINUTES,
    val isLoadingSpamSettings: Boolean = false,
    val spamHubId: String? = null,
    val spamSettingsError: String? = null,

    // System health
    val systemHealth: SystemHealth? = null,
    val isLoadingHealth: Boolean = false,
    val healthError: String? = null,

    val erasureRequests: List<ErasureRequestEntry> = emptyList(),
    val isLoadingErasure: Boolean = false,
    val erasureError: String? = null,
    val showImmediateErasureDialog: String? = null,
    val immediateErasureJustification: String = "",

    val retentionCategories: List<RetentionCategoryEntry> = emptyList(),
    val isLoadingRetention: Boolean = false,
    val retentionError: String? = null,
    val isSavingRetention: Boolean = false,
    /** The hub [retentionCategories] were read from: the only one they may be saved to. */
    val retentionHubId: String? = null,

    val platformBans: List<PlatformBanListResponseBan> = emptyList(),
    val isLoadingPlatformBans: Boolean = false,
    val platformBansError: String? = null,
    val showAddPlatformBanDialog: Boolean = false,
    val platformBanSearchQuery: String = "",
    val platformBanSearchResults: List<SearchBansResponseBan> = emptyList(),
) {
    /**
     * A save replaces every credential the hub has stored, and this form holds only Twilio's two. Any
     * other provider, or one left blank, would be saved with credentials missing.
     */
    val canSaveTelephony: Boolean
        get() = telephonyProvider == TelephonyProviderType.Twilio &&
            telephonyAccountSid.isNotBlank() && telephonyAuthToken.isNotBlank()

    /** A load or a save in flight replaces the rows with its answer, over anything typed meanwhile. */
    val canEditRetention: Boolean
        get() = !isLoadingRetention && !isSavingRetention

    /** Something changed, every field is a number, and the rows are at rest. */
    val canSaveRetention: Boolean
        get() = canEditRetention &&
            retentionCategories.all { it.days != null } && retentionCategories.any { it.isChanged }
}

/**
 * ViewModel for the Admin panel.
 *
 * Provides CRUD operations for users, ban lists, audit logs, and invites.
 * Only accessible to users with admin role. Data is fetched on tab selection
 * to avoid unnecessary API calls.
 *
 * On an admin section screen the route carries [SECTION_ARG]; that section is
 * selected (and its data loaded) once, when the ViewModel is created.
 */
// ══════════════════════════════════════════════════════════════════════════════
// Applying a server copy of a settings group onto the screen state
// ══════════════════════════════════════════════════════════════════════════════
//
// Every one of these routes answers with what it stored — after its own clamps
// and, for telephony, after encrypting the credentials — so the control ends up
// showing the stored value rather than the one that was dragged or typed. Each
// field of the generated types is nullable (the schemas are all-optional input
// shapes), and a field the server did not send keeps its current value rather
// than resetting to a default.

private fun AdminUiState.applying(settings: CallSettings): AdminUiState = copy(
    queueTimeoutSeconds = settings.queueTimeoutSeconds ?: queueTimeoutSeconds,
    voicemailMaxSeconds = settings.voicemailMaxSeconds ?: voicemailMaxSeconds,
)

private fun AdminUiState.applying(settings: TranscriptionSettings): AdminUiState = copy(
    transcriptionEnabled = settings.globalEnabled ?: transcriptionEnabled,
    transcriptionOptOut = settings.allowUserOptOut ?: transcriptionOptOut,
)

/**
 * `voiceCAPTCHAEnabled`, not `voiceCaptchaEnabled`, is the generated property
 * name. The wire key is `voiceCaptchaEnabled` — the schema's — and codegen
 * carries it on a `@SerialName`:
 *
 *     data class SpamSettings (
 *         ...
 *         @SerialName("voiceCaptchaEnabled")
 *         val voiceCAPTCHAEnabled: Boolean? = null
 *     )
 *
 * quicktype's `acronym-style: pascal` does uppercase CAPTCHA, in Swift as well
 * as Kotlin (`packages/protocol/generated/{kotlin/Types.kt,swift/Types.swift}`).
 * Worth stating in the source because `packages/protocol/generated/` is
 * gitignored and built on demand, so the declaration is not in a fresh
 * checkout: reading the property name out of `settings.ts` instead gives the
 * wrong answer, and `bun run codegen` is a prerequisite for compiling — or
 * reviewing — this file.
 */
private fun AdminUiState.applying(settings: SpamSettings): AdminUiState = copy(
    voiceCaptchaEnabled = settings.voiceCAPTCHAEnabled ?: voiceCaptchaEnabled,
    rateLimitEnabled = settings.rateLimitEnabled ?: rateLimitEnabled,
    maxCallsPerMinute = settings.maxCallsPerMinute ?: maxCallsPerMinute,
    blockDurationMinutes = settings.blockDurationMinutes ?: blockDurationMinutes,
)

/** `null` means no provider is configured, which leaves the form empty. */
private fun AdminUiState.applying(provider: TelephonyProviderConfig?): AdminUiState =
    if (provider == null) this else copy(
        telephonyProvider = provider.type,
        telephonyAccountSid = provider.accountSid ?: "",
        telephonyAuthToken = provider.authToken ?: "",
        telephonyPhoneNumber = provider.phoneNumber ?: "",
    )

@HiltViewModel
class AdminViewModel @Inject constructor(
    private val apiService: ApiService,
    savedStateHandle: SavedStateHandle,
    private val cryptoService: CryptoService,
    private val inviteSigner: InviteSigner,
    private val sessionState: SessionState,
    private val memberBundles: MemberBundlesWriter,
    private val activeHubState: ActiveHubState,
) : ViewModel() {

    companion object {
        /** Route argument naming the admin sidebar section a screen shows. */
        const val SECTION_ARG = "section"
    }

    private val _uiState = MutableStateFlow(AdminUiState())
    val uiState: StateFlow<AdminUiState> = _uiState.asStateFlow()

    /**
     * One-shot event carrying the one-time volunteer nsec returned by the server.
     * Use a Channel (not StateFlow) so the sensitive value is never retained in persistent
     * ViewModel state — it fires once, is consumed by the UI, and is gone.
     */
    private val _nsecEvent = Channel<String>(Channel.CONFLATED)
    val nsecEvent = _nsecEvent.receiveAsFlow()

    private var adminShiftsJob: Job? = null
    private var fallbackLoadJob: Job? = null

    /**
     * The fallback-group save. Kept apart from [fallbackLoadJob] so that a reload (the Shifts tab
     * reads again every time it is shown) can never cancel a save, and a read never overtakes it.
     */
    private var fallbackSaveJob: Job? = null

    /**
     * Counts the hubs the Shifts tab has been browsing. A save belongs to the hub it was made on:
     * once the hub changes it writes nothing, so a save queued behind another one cannot show one
     * hub's group on the next.
     */
    private var browsingEpoch = 0

    /** The retention screen holds one hub's rows: a hub change cancels its load and its save (#3507). */
    private var retentionLoadJob: Job? = null
    private var retentionSaveJob: Job? = null

    /** Reads and writes of the browsed hub's rows and settings: a hub change cancels them (#4309). */
    private val hubJobs = mutableListOf<Job>()

    private val sectionArg: String? = savedStateHandle[SECTION_ARG]

    init {
        if (sectionArg != null) selectAdminSection(sectionArg) else loadVolunteers()
        activeHubState.launchOnBrowsingChange(viewModelScope) { onBrowsingChanged() }
    }

    /**
     * Everything here but the deployment's own settings belongs to one hub: when the browsed
     * hub changes (or the hub list settles after the screen was opened) the previous hub's rows
     * and settings are dropped and what is on screen is read again.
     */
    private fun onBrowsingChanged() {
        adminShiftsJob?.cancel()
        fallbackLoadJob?.cancel()
        // The save belongs to the hub it was made for: its outcome must not land on the next one.
        browsingEpoch++
        fallbackSaveJob?.cancel()
        retentionLoadJob?.cancel()
        retentionSaveJob?.cancel()
        hubJobs.forEach(Job::cancel)
        hubJobs.clear()
        _uiState.update {
            it.withoutHubData().copy(
                retentionCategories = emptyList(),
                retentionHubId = null,
                isLoadingRetention = false,
                isSavingRetention = false,
                retentionError = null,
                adminShifts = emptyList(),
                isLoadingAdminShifts = false,
                adminShiftsError = null,
                showCreateShiftDialog = false,
                editingShift = null,
                fallbackPubkeys = null,
                fallbackCandidates = emptyList(),
                fallbackError = null,
                showFallbackDialog = false,
                isSavingFallback = false,
            )
        }
        val shown = _uiState.value
        when {
            shown.selectedTab == AdminTab.SHIFTS -> loadShiftsTab()
            sectionArg == null -> selectTab(shown.selectedTab)
        }
        selectAdminSection(shown.selectedAdminSection)
    }

    private fun AdminUiState.withoutHubData() = copy(
        volunteers = emptyList(),
        isLoadingVolunteers = false,
        volunteersError = null,
        bans = emptyList(),
        banReasons = emptyMap(),
        isLoadingBans = false,
        bansError = null,
        showAddBanDialog = false,
        showBulkImportDialog = false,
        banDialogHubId = null,
        auditEntries = emptyList(),
        isLoadingAudit = false,
        auditError = null,
        auditPage = 1,
        auditTotal = 0,
        hasMoreAuditPages = false,
        customFields = emptyList(),
        isLoadingFields = false,
        fieldsError = null,
        fieldsSaved = false,
        showCreateFieldDialog = false,
        editingField = null,
        telephonyHubId = null,
        telephonyProvider = TelephonyProviderType.Twilio,
        telephonyAccountSid = "",
        telephonyAuthToken = "",
        telephonyPhoneNumber = "",
        isLoadingTelephony = false,
        telephonyError = null,
        callSettingsHubId = null,
        queueTimeoutSeconds = DEFAULT_QUEUE_TIMEOUT_SECONDS,
        voicemailMaxSeconds = DEFAULT_VOICEMAIL_MAX_SECONDS,
        isLoadingCallSettings = false,
        callSettingsError = null,
        ivrHubId = null,
        ivrEnabledLanguages = emptyList(),
        isLoadingIvrLanguages = false,
        ivrLanguagesError = null,
        erasureRequests = emptyList(),
        isLoadingErasure = false,
        erasureError = null,
        showImmediateErasureDialog = null,
        immediateErasureJustification = "",
        spamHubId = null,
        voiceCaptchaEnabled = false,
        rateLimitEnabled = true,
        maxCallsPerMinute = DEFAULT_MAX_CALLS_PER_MINUTE,
        blockDurationMinutes = DEFAULT_BLOCK_DURATION_MINUTES,
        isLoadingSpamSettings = false,
        spamSettingsError = null,
    )

    private fun launchForHub(block: suspend CoroutineScope.() -> Unit) {
        hubJobs += viewModelScope.launch(block = block)
    }

    /** A request a hub change cancelled has nothing to say about the next hub's screen. */
    private suspend fun rethrowIfCancelled(e: Exception) {
        if (e is CancellationException) throw e
        currentCoroutineContext().ensureActive()
    }

    /**
     * Whether the outcome of an action sent to [hubId] still belongs on screen. The action itself is
     * never cancelled by a hub change: it was asked for, and it goes to the hub it was asked in.
     */
    private fun isBrowsing(hubId: String?): Boolean = activeHubState.activeHubId.value == hubId

    /**
     * The hub a settings form may be saved to: the one it was read from, while that is still the
     * browsed one. Never another hub, and never the deployment default behind the unscoped
     * route (#4309).
     */
    private fun saveTarget(readFrom: String?): String? =
        readFrom?.takeIf { it == activeHubState.activeHubId.value }

    /**
     * Switch to a different admin tab and load its data.
     */
    fun selectTab(tab: AdminTab) {
        _uiState.update { it.copy(selectedTab = tab) }
        when (tab) {
            AdminTab.VOLUNTEERS -> loadVolunteers()
            AdminTab.BANS -> loadBans()
            AdminTab.AUDIT -> loadAuditLog(page = 1)
            AdminTab.INVITES -> loadInvites()
            AdminTab.FIELDS -> loadCustomFields()
            AdminTab.SCHEMA -> { /* Schema browser handled inline via SchemaBrowserViewModel */ }
            // ShiftScheduleTab loads when it is shown, which also covers coming back to it
            // from a shift's detail screen.
            AdminTab.SHIFTS -> {}
            AdminTab.SETTINGS -> loadAdminSettings()
            AdminTab.SYSTEM_HEALTH -> loadSystemHealth()
        }
    }

    /**
     * Select an admin section by slug (used by sidebar navigation).
     * Loads relevant data for sections that need it.
     */
    fun selectAdminSection(slug: String) {
        _uiState.update { it.copy(selectedAdminSection = slug) }
        when (slug) {
            "transcription" -> loadTranscriptionSettings()
            "report-types" -> loadReportCategories()
            "call-settings" -> loadCallSettings()
            "phone-menu-languages" -> loadIvrLanguages()
            "spam-protection" -> loadSpamSettings()
            "phone-provider" -> loadTelephonySettings()
            "custom-fields" -> loadCustomFields()
            "bans", "platform-bans" -> loadBans()
            "audit", "platform-audit" -> loadAuditLog(page = 1)
            "health", "platform-health" -> loadSystemHealth()
            "erasure-queue", "gdpr-erasure" -> loadErasureRequests()
            "retention" -> loadRetentionSettings()
            "platform-bans-manage" -> loadPlatformBans()
        }
    }

    // ---- Users ----

    fun loadVolunteers() {
        launchForHub {
            _uiState.update {
                it.copy(isLoadingVolunteers = true, volunteersError = null)
            }

            try {
                val response = apiService.getMemberDirectory()
                _uiState.update {
                    it.copy(
                        volunteers = response.members,
                        isLoadingVolunteers = false,
                    )
                }
            } catch (e: Exception) {
                rethrowIfCancelled(e)
                _uiState.update {
                    it.copy(
                        isLoadingVolunteers = false,
                        volunteersError = e.message ?: "Failed to load users",
                    )
                }
            }
        }
    }

    fun setVolunteerSearchQuery(query: String) {
        _uiState.update { it.copy(volunteerSearchQuery = query) }
    }

    /**
     * Filter users by search query (matches display name or pubkey prefix).
     */
    fun filteredVolunteers(): List<Member> {
        val query = _uiState.value.volunteerSearchQuery.lowercase()
        if (query.isBlank()) return _uiState.value.volunteers

        return _uiState.value.volunteers.filter { user ->
            (user.displayName?.lowercase()?.contains(query) == true) ||
                    user.pubkey.lowercase().contains(query)
        }
    }

    // ---- Ban List ----

    fun loadBans() {
        launchForHub {
            _uiState.update { it.copy(isLoadingBans = true, bansError = null) }

            try {
                // A hub's ban list exists only under its hub (`/api/hubs/{id}/bans`, #2463).
                // The platform list is a different resource, `/api/admin/bans`.
                val response = apiService.request<BanListResponse>(
                    "GET",
                    apiService.activeHubPath("/api/bans"),
                )
                // A ban's reason is sealed to the hub's admins (#2191): open each on this device.
                val reasons = buildMap<String, OpenedBanReason> {
                    response.bans.forEach { ban ->
                        BanReason.open(ban.encryptedReason, cryptoService)?.let { put(ban.phoneHash, it) }
                    }
                }
                _uiState.update {
                    it.copy(
                        bans = response.bans,
                        banReasons = reasons,
                        isLoadingBans = false,
                    )
                }
            } catch (e: Exception) {
                rethrowIfCancelled(e)
                _uiState.update {
                    it.copy(
                        isLoadingBans = false,
                        bansError = e.message ?: "Failed to load ban list",
                    )
                }
            }
        }
    }

    fun showAddBanDialog() {
        _uiState.update { it.copy(showAddBanDialog = true, banDialogHubId = apiService.activeHubIdOrNull()) }
    }

    fun dismissAddBanDialog() {
        _uiState.update { it.copy(showAddBanDialog = false) }
    }

    /**
     * Ban one number, in the hub the dialog was opened in. The server takes the E.164 number itself
     * (`createBanBodySchema`) and hashes it with its own key — the client never sends, or computes,
     * a hash.
     */
    fun addBan(phone: String, reason: String?) {
        if (!_uiState.value.showAddBanDialog) return
        sendBans("Failed to add ban", reason) { hubId, encryptedReason ->
            apiService.requestNoContent(
                "POST",
                apiService.hubPath(hubId, "/api/bans"),
                CreateBanBody(phone = phone.trim(), encryptedReason = encryptedReason),
            )
        }
    }

    /**
     * Seals [reason] to the admins of the hub the open dialog belongs to and has [send] post to that
     * same hub: sealing takes requests of its own, and the browsed hub can change during them (#4309).
     */
    private fun sendBans(
        failure: String,
        reason: String?,
        send: suspend (hubId: String, encryptedReason: SealedShiftField?) -> Unit,
    ) {
        val openedIn = _uiState.value.banDialogHubId
        viewModelScope.launch {
            _uiState.update { it.copy(bansError = null) }

            try {
                val hubId = openedIn ?: throw NoActiveHubException()
                // The reason leaves the phone sealed to this device and the hub's admins (#2191).
                val encryptedReason = BanReason.seal(reason.orEmpty(), cryptoService) {
                    sessionState.adminReaders(apiService, hubId)
                }
                send(hubId, encryptedReason)
                if (!isBrowsing(openedIn)) return@launch
                // Closed only once it is stored: a reason no admin could read keeps the dialog open.
                _uiState.update {
                    it.copy(showAddBanDialog = false, showBulkImportDialog = false, banDialogHubId = null)
                }
                loadBans()
            } catch (e: Exception) {
                if (!isBrowsing(openedIn)) return@launch
                _uiState.update { it.copy(bansError = e.message ?: failure) }
            }
        }
    }

    /** Unban by the ban's `phoneHash` — the key `DELETE /api/bans/:phoneHash` takes. */
    fun removeBan(phoneHash: String, confirmation: DeletionConfirmed) {
        confirmation.requireFor(AdminDeletion.BAN, phoneHash)
        viewModelScope.launch {
            _uiState.update { it.copy(bansError = null) }

            try {
                apiService.requestNoContent("DELETE", apiService.activeHubPath("/api/bans/$phoneHash"))
                loadBans()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(bansError = e.message ?: "Failed to remove ban")
                }
            }
        }
    }

    // ---- Audit Log ----

    fun loadAuditLog(page: Int = 1) {
        launchForHub {
            _uiState.update { it.copy(isLoadingAudit = true, auditError = null) }

            try {
                val response = apiService.request<AuditLogResponse>(
                    "GET",
                    apiService.activeHubPath("/api/audit") + "?page=$page&limit=50",
                )

                _uiState.update {
                    val allEntries = if (page == 1) {
                        response.entries
                    } else {
                        it.auditEntries + response.entries
                    }
                    it.copy(
                        auditEntries = allEntries,
                        isLoadingAudit = false,
                        auditPage = page,
                        auditTotal = response.total.toInt(),
                        hasMoreAuditPages = allEntries.size < response.total.toInt(),
                    )
                }
            } catch (_: NoActiveHubException) {
                // No hub to browse: nothing to load, which is not a failure (#2405).
                _uiState.update {
                    it.copy(auditEntries = emptyList(), isLoadingAudit = false, auditTotal = 0, hasMoreAuditPages = false)
                }
            } catch (e: Exception) {
                rethrowIfCancelled(e)
                _uiState.update {
                    it.copy(
                        isLoadingAudit = false,
                        auditError = e.message ?: "Failed to load audit log",
                    )
                }
            }
        }
    }

    fun loadNextAuditPage() {
        val state = _uiState.value
        if (!state.hasMoreAuditPages || state.isLoadingAudit) return
        loadAuditLog(page = state.auditPage + 1)
    }

    // ---- Invites ----

    fun loadInvites() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoadingInvites = true, invitesError = null) }

            try {
                // Not hp(): the server mounts invites at /api/invites, unscoped —
                // /api/admin/invites never existed and always answered 404 (#1047).
                val response = apiService.request<InvitesListResponse>(
                    "GET",
                    "/api/invites",
                )
                _uiState.update {
                    it.copy(
                        invites = response.invites,
                        inviteLinks = response.invites.mapNotNull { invite ->
                            inviteLink(invite.code, invite.hubID)?.let { link -> invite.code to link }
                        }.toMap(),
                        isLoadingInvites = false,
                    )
                }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isLoadingInvites = false,
                        invitesError = e.message ?: "Failed to load invites",
                    )
                }
            }
        }
    }

    /**
     * The link an invite is shared as, anchored on this device's own verified head of its
     * hub — never on the anchor the listing serves. Null with no verified head.
     */
    private fun inviteLink(code: String, hubId: String?): String? {
        val anchor = hubId?.let(inviteSigner::verifiedAnchor) ?: return null
        return InviteCodeParser.link(code, apiService.getBaseUrl(), anchor)
    }

    fun showCreateInviteDialog() {
        _uiState.update { it.copy(showCreateInviteDialog = true, createdInviteCode = null, createdInviteLink = null) }
    }

    fun dismissCreateInviteDialog() {
        _uiState.update { it.copy(showCreateInviteDialog = false, createdInviteCode = null, createdInviteLink = null) }
    }

    fun createInvite(name: String, phone: String, roleIds: List<String>) {
        viewModelScope.launch {
            _uiState.update { it.copy(invitesError = null) }

            try {
                // The server requires name + phone and takes role IDs, not a
                // role name. hubId travels in the body because /api/invites is
                // not hub-scoped — omitting it is a 400 once the server has
                // several active hubs (the admin's membership does not imply
                // one), so send the hub being browsed as the desktop does.
                // ...and it carries this device's verified anchor for the hub, after
                // the invite's bundles are defined on the chain (#3133, wire spec §5.7).
                val hubId = apiService.activeHubIdOrNull() ?: error("No hub selected")
                // ...and the invite is signed by this device (#3142): the crate signs
                // {hub, inviteCodeHash, bundles, anchor, inviter} under the code this
                // device chose, so a server can neither fabricate nor widen it.
                val signed = inviteSigner.signInvite(hubId, roleIds)
                val request = CreateInviteBody(
                    anchor = signed.anchor,
                    code = signed.code,
                    inviterSignature = signed.signature,
                    name = name,
                    phone = phone,
                    hubID = hubId,
                    roleIDS = roleIds,
                )
                val response = apiService.request<CreateInviteResponse>(
                    "POST",
                    "/api/invites",
                    request,
                )
                _uiState.update {
                    it.copy(
                        createdInviteCode = response.invite.code,
                        createdInviteLink = InviteCodeParser.link(signed.code, apiService.getBaseUrl(), signed.anchor),
                    )
                }
                loadInvites()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        invitesError = e.message ?: "Failed to create invite",
                    )
                }
            }
        }
    }

    fun clearCreatedInviteCode() {
        _uiState.update { it.copy(createdInviteCode = null, createdInviteLink = null) }
    }

    /**
     * Revoke an invite code via `DELETE /api/invites/:code` (the same unscoped
     * route the desktop client calls — the server permission-gates it with
     * `invites:revoke` and audits `inviteRevoked`). Optimistic removal,
     * mirroring `src/client/routes/users.tsx`: the card disappears immediately
     * and is restored if the request fails.
     */
    fun revokeInvite(code: String) {
        val removed = _uiState.value.invites.firstOrNull { it.code == code } ?: return
        _uiState.update {
            it.copy(
                invites = it.invites.filter { invite -> invite.code != code },
                invitesError = null,
            )
        }
        viewModelScope.launch {
            try {
                // Not hp(): invites live at the unscoped /api/invites mount,
                // exactly like list/create above (#1047).
                apiService.requestNoContent("DELETE", "/api/invites/$code")
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        invites = it.invites + removed,
                        invitesError = e.message ?: "Failed to revoke invite",
                    )
                }
            }
        }
    }

    // ---- User CRUD ----

    fun showAddVolunteerDialog() {
        _uiState.update { it.copy(showAddVolunteerDialog = true, createdVolunteerDeviceKey = null) }
    }

    fun dismissAddVolunteerDialog() {
        _uiState.update { it.copy(showAddVolunteerDialog = false) }
    }

    fun clearCreatedVolunteerDeviceKey() {
        _uiState.update { it.copy(createdVolunteerDeviceKey = null) }
    }

    fun createVolunteer(name: String, phone: String, role: String = "role-volunteer") {
        viewModelScope.launch {
            _uiState.update { it.copy(showAddVolunteerDialog = false, volunteersError = null) }
            try {
                val request = CreateUserRequest(name = name, phone = phone, role = role)
                val response = apiService.request<CreateUserResponse>(
                    "POST", "/api/users", request,
                )
                _uiState.update { it.copy(createdVolunteerDeviceKey = response.deviceKey) }
                loadVolunteers()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(volunteersError = e.message ?: "Failed to create user")
                }
            }
        }
    }

    fun showDeleteVolunteerDialog(volunteerId: String) {
        _uiState.update { it.copy(showDeleteVolunteerDialog = volunteerId) }
    }

    fun dismissDeleteVolunteerDialog() {
        _uiState.update { it.copy(showDeleteVolunteerDialog = null) }
    }

    fun deleteVolunteer(volunteerId: String) {
        viewModelScope.launch {
            _uiState.update { it.copy(showDeleteVolunteerDialog = null, volunteersError = null, rotationPendingGroups = 0) }
            try {
                val hubId = apiService.activeHubIdOrThrow()
                // The account first, while they are still a member; then off the hub's
                // chain, which re-keys what they could read in the same action.
                apiService.requestNoContent("DELETE", apiService.hubPath(hubId, "/api/users/$volunteerId"))
                val pending = memberBundles.setMemberBundles(hubId, volunteerId, emptyList())
                _uiState.update { it.copy(rotationPendingGroups = pending) }
                loadVolunteers()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(volunteersError = e.message ?: "Failed to delete user")
                }
            }
        }
    }

    // ---- Bulk Ban Import ----

    fun showBulkImportDialog() {
        _uiState.update { it.copy(showBulkImportDialog = true, banDialogHubId = apiService.activeHubIdOrNull()) }
    }

    fun dismissBulkImportDialog() {
        _uiState.update { it.copy(showBulkImportDialog = false) }
    }

    fun bulkImportBans(phones: List<String>, reason: String?) {
        if (!_uiState.value.showBulkImportDialog) return
        sendBans("Failed to import bans", reason) { hubId, encryptedReason ->
            apiService.requestNoContent(
                "POST",
                apiService.hubPath(hubId, "/api/bans/bulk"),
                BulkBanRequest(phones = phones, encryptedReason = encryptedReason),
            )
        }
    }

    // ---- Audit Filters ----

    fun setAuditSearchQuery(query: String) {
        _uiState.update { it.copy(auditSearchQuery = query) }
        loadAuditLog(page = 1)
    }

    fun setAuditEventFilter(filter: String) {
        _uiState.update { it.copy(auditEventFilter = filter) }
        loadAuditLog(page = 1)
    }

    fun clearAuditFilters() {
        _uiState.update { it.copy(auditSearchQuery = "", auditEventFilter = "all") }
        loadAuditLog(page = 1)
    }

    // ---- Custom Fields ----

    fun loadCustomFields() {
        launchForHub {
            _uiState.update { it.copy(isLoadingFields = true, fieldsError = null) }
            try {
                // `settings/custom-fields`, not `/api/admin/custom-fields` (#1149), under the
                // hub: a hub admin with no deployment role reads the fields there (#4309).
                val response = apiService.request<CustomFieldsResponse>(
                    "GET", apiService.activeHubPath("/api/settings/custom-fields"),
                )
                _uiState.update {
                    it.copy(customFields = response.fields, isLoadingFields = false)
                }
            } catch (e: Exception) {
                rethrowIfCancelled(e)
                _uiState.update {
                    it.copy(isLoadingFields = false, fieldsError = e.message ?: "Failed to load fields")
                }
            }
        }
    }

    fun showCreateFieldDialog() {
        _uiState.update { it.copy(showCreateFieldDialog = true, editingField = null) }
    }

    fun showEditFieldDialog(field: CustomFieldDef) {
        _uiState.update { it.copy(showCreateFieldDialog = true, editingField = field) }
    }

    fun dismissFieldDialog() {
        _uiState.update { it.copy(showCreateFieldDialog = false, editingField = null) }
    }

    /**
     * Add a field, or change the one the dialog was opened on, then save. The edit is applied to
     * the field as the server holds it now, so a setting changed elsewhere since it was opened
     * stays. A new field is always appended, so one whose name is taken is refused by the server
     * instead of replacing the field that has it.
     */
    fun saveCustomField(edit: CustomFieldEdit) {
        val original = _uiState.value.editingField
        viewModelScope.launch {
            _uiState.update {
                it.copy(showCreateFieldDialog = false, editingField = null, fieldsError = null, fieldsSaved = false)
            }
            try {
                changeCustomFields { stored ->
                    val fields = stored.map { it.toBodyField() }
                    val index = stored.indexOfFirst { it.id == original?.id }
                    if (index < 0) {
                        fields + edit.bodyField(original, fields.size)
                    } else {
                        fields.mapIndexed { i, field -> if (i == index) edit.bodyField(stored[i], i) else field }
                    }
                }
                _uiState.update { it.copy(fieldsSaved = true) }
                loadCustomFields()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(fieldsError = e.message ?: "Failed to save field")
                }
            }
        }
    }

    /** Delete the field with this [id]. */
    fun deleteCustomField(id: String, confirmation: DeletionConfirmed) {
        confirmation.requireFor(AdminDeletion.CUSTOM_FIELD, id)
        viewModelScope.launch {
            _uiState.update { it.copy(fieldsError = null, fieldsSaved = false) }
            try {
                changeCustomFields { stored -> stored.filter { it.id != id }.map { it.toBodyField() } }
                _uiState.update { it.copy(fieldsSaved = true) }
                loadCustomFields()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(fieldsError = e.message ?: "Failed to delete field")
                }
            }
        }
    }

    /**
     * The custom fields are the deployment's, and `PUT` replaces them all, so a change is made to
     * a fresh read of the route that is written: never to a list a hub's permissions filtered or
     * a failed load left empty.
     */
    private suspend fun changeCustomFields(change: (List<CustomFieldDef>) -> List<CustomFieldsBodyField>) {
        val current = apiService.request<CustomFieldsResponse>("GET", "/api/settings/custom-fields").fields
        apiService.requestNoContent(
            "PUT",
            "/api/settings/custom-fields",
            CustomFieldsBody(fields = change(current)),
        )
    }

    // ---- Admin Shift Management ----

    /** Everything the Shifts tab shows. */
    fun loadShiftsTab() {
        loadAdminShifts()
        loadFallbackGroup()
    }

    fun loadAdminShifts() {
        adminShiftsJob?.cancel()
        adminShiftsJob = viewModelScope.launch {
            _uiState.update { it.copy(isLoadingAdminShifts = true, adminShiftsError = null) }
            try {
                val response = apiService.request<ShiftsListResponse>(
                    "GET", apiService.activeHubPath("/api/shifts"),
                )
                _uiState.update {
                    it.copy(adminShifts = response.shifts, isLoadingAdminShifts = false)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: NoActiveHubException) {
                // No hub to browse: nothing to load, which is not a failure (#2405, #2461).
                _uiState.update { it.copy(adminShifts = emptyList(), isLoadingAdminShifts = false) }
            } catch (_: HubMembershipPendingException) {
                // The hub list is still loading: [onBrowsingChanged] reads again when it settles.
                _uiState.update { it.copy(adminShifts = emptyList(), isLoadingAdminShifts = true) }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isLoadingAdminShifts = false,
                        adminShiftsError = e.message ?: "Failed to load shifts",
                    )
                }
            }
        }
    }

    /**
     * Read who is in the fallback ring group, then the hub's members to name them and to choose
     * from. A user without `shifts:manage-fallback` is answered 403 and is simply not offered
     * the section; any other failure is reported, never shown as an empty group.
     *
     * A save still in flight is waited for first: a read asked before the server has applied it
     * would return the old group and put it back over the one the admin just chose.
     */
    fun loadFallbackGroup() {
        fallbackLoadJob?.cancel()
        fallbackLoadJob = viewModelScope.launch {
            _uiState.update { it.copy(fallbackError = null) }
            fallbackSaveJob?.join()
            try {
                val group = apiService.request<FallbackGroup>(
                    "GET", apiService.activeHubPath("/api/shifts/fallback"),
                )
                _uiState.update { it.copy(fallbackPubkeys = group.userPubkeys) }
                val directory = apiService.getMemberDirectory()
                _uiState.update { it.copy(fallbackCandidates = directory.members) }
            } catch (e: CancellationException) {
                throw e
            } catch (_: NoActiveHubException) {
                _uiState.update { it.copy(fallbackPubkeys = null) }
            } catch (_: HubMembershipPendingException) {
                _uiState.update { it.copy(fallbackPubkeys = null) }
            } catch (e: Exception) {
                if (e is ApiException && e.code == 403) {
                    _uiState.update { it.copy(fallbackPubkeys = null) }
                } else {
                    _uiState.update { it.copy(fallbackError = e.message ?: "Failed to load fallback group") }
                }
            }
        }
    }

    fun dismissAdminShiftsError() {
        _uiState.update { it.copy(adminShiftsError = null) }
    }

    fun dismissFallbackError() {
        _uiState.update { it.copy(fallbackError = null) }
    }

    fun showFallbackDialog() {
        _uiState.update { it.copy(showFallbackDialog = true) }
    }

    fun dismissFallbackDialog() {
        _uiState.update { it.copy(showFallbackDialog = false) }
    }

    fun showCreateShiftDialog() {
        _uiState.update { it.copy(showCreateShiftDialog = true, editingShift = null) }
    }

    fun showEditShiftDialog(shift: ShiftResponse) {
        _uiState.update { it.copy(showCreateShiftDialog = true, editingShift = shift) }
    }

    fun dismissShiftDialog() {
        _uiState.update { it.copy(showCreateShiftDialog = false, editingShift = null) }
    }

    /**
     * Create a new shift. [days] is the 0=Sun..6=Sat recurrence (see
     * [org.llamenos.hotline.util.DateFormatUtils.shortDayName]) — always required,
     * since the server has no default for a brand-new shift.
     */
    fun createShift(
        name: String,
        startTime: String,
        endTime: String,
        days: List<Int>,
        volunteerIds: List<String> = emptyList(),
    ) {
        viewModelScope.launch {
            _uiState.update { it.copy(showCreateShiftDialog = false, editingShift = null, adminShiftsError = null) }
            try {
                val request = CreateShiftBody(
                    id = java.util.UUID.randomUUID().toString(),
                    encryptedName = name,
                    startTime = startTime,
                    endTime = endTime,
                    days = days.map { it.toLong() },
                    userPubkeys = volunteerIds,
                )
                apiService.requestNoContent("POST", apiService.activeHubPath("/api/shifts"), request)
                loadAdminShifts()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(adminShiftsError = e.message ?: "Failed to create shift")
                }
            }
        }
    }

    /**
     * Update an existing shift. [days] is always sent explicitly (never defaulted) —
     * the edit dialog pre-fills it from the shift being edited, so saving an unrelated
     * field (name, time) never silently rewrites recurrence (issue #1149).
     * This dialog doesn't surface volunteer assignment, so it never names anyone to add
     * or remove; that happens via [ShiftDetailViewModel].
     */
    fun updateShift(
        shiftId: String,
        name: String,
        startTime: String,
        endTime: String,
        days: List<Int>,
    ) {
        viewModelScope.launch {
            _uiState.update { it.copy(showCreateShiftDialog = false, editingShift = null, adminShiftsError = null) }
            try {
                val request = UpdateShiftBody(
                    encryptedName = name,
                    startTime = startTime,
                    endTime = endTime,
                    days = days.map { it.toLong() },
                )
                // PATCH, the only update verb the server mounts on this path
                // (`shifts.patch('/:id')`). The `PUT` sent here before answered
                // 404, so no shift edit from Android was ever stored — the same
                // defect as the nine admin settings screens in #1724.
                apiService.requestNoContent("PATCH", apiService.activeHubPath("/api/shifts/$shiftId"), request)
                loadAdminShifts()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(adminShiftsError = e.message ?: "Failed to update shift")
                }
            }
        }
    }

    fun deleteShift(shiftId: String, confirmation: DeletionConfirmed) {
        confirmation.requireFor(AdminDeletion.SHIFT, shiftId)
        viewModelScope.launch {
            _uiState.update { it.copy(adminShiftsError = null) }
            try {
                apiService.requestNoContent("DELETE", apiService.activeHubPath("/api/shifts/$shiftId"))
                loadAdminShifts()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(adminShiftsError = e.message ?: "Failed to delete shift")
                }
            }
        }
    }

    /**
     * Save the fallback ring group. The save runs on [fallbackSaveJob], which a reload does not
     * touch; a read still in flight was asked before this save, so it is cancelled rather than
     * allowed to put the old group back. Saves are applied one after another, the last one wins,
     * each to the hub it was made on.
     * [AdminUiState.isSavingFallback] is cleared however the save ends, cancellation included.
     */
    fun setFallbackGroup(volunteerIds: List<String>) {
        fallbackLoadJob?.cancel()
        val epoch = browsingEpoch
        // The hub is fixed now, not when the save gets its turn: a save queued behind another
        // must still go to the hub it was made on. A missing hub is reported by the save below.
        val hubId = runCatching { apiService.activeHubIdOrThrow() }
        val previousSave = fallbackSaveJob
        fallbackSaveJob = viewModelScope.launch {
            // Waited for even if this save is cancelled (a hub switch cancels the newest one): a
            // cancelled join returns at once, and then this job would end before the save ahead of
            // it — and a read, which waits only on the newest save, would overtake that save.
            withContext(NonCancellable) { previousSave?.join() }
            if (epoch != browsingEpoch) return@launch
            _uiState.update { it.copy(showFallbackDialog = false, isSavingFallback = true, fallbackError = null) }
            try {
                val request = FallbackGroup(userPubkeys = volunteerIds)
                apiService.requestNoContent("PUT", apiService.hubPath(hubId.getOrThrow(), "/api/shifts/fallback"), request)
                if (epoch == browsingEpoch) _uiState.update { it.copy(fallbackPubkeys = volunteerIds) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (epoch == browsingEpoch) {
                    _uiState.update { it.copy(fallbackError = e.message ?: "Failed to set fallback group") }
                }
            } finally {
                // A hub change has already reset the flag for the hub it moved to.
                if (epoch == browsingEpoch) _uiState.update { it.copy(isSavingFallback = false) }
            }
        }
    }

    // ---- Admin Settings ----

    private fun loadAdminSettings() {
        loadTranscriptionSettings()
        // Load all settings sub-sections in parallel
        loadReportCategories()
        loadTelephonySettings()
        loadCallSettings()
        loadIvrLanguages()
        loadSpamSettings()
    }

    /**
     * Load the hub's transcription settings.
     *
     * `GET /api/settings/transcription` — the path the server mounts. This used
     * to read `/api/admin/settings`, which does not exist: the worker mounts
     * only `/admin/security-events`, `/admin/devices` and `/admin/events` under
     * that prefix, so the request 404'd and both switches sat at `false`
     * whatever the hub actually had configured (#1724).
     */
    private fun loadTranscriptionSettings() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoadingSettings = true, settingsError = null) }
            try {
                val stored = apiService.request<TranscriptionSettings>(
                    "GET",
                    "/api/settings/transcription",
                )
                _uiState.update { it.applying(stored).copy(isLoadingSettings = false) }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(isLoadingSettings = false, settingsError = e.message)
                }
            }
        }
    }

    /**
     * Turn transcription on or off for the whole hub.
     *
     * `PATCH /api/settings/transcription`, the only write method the server
     * mounts, with the route's own response applied back onto the switch — so
     * it ends up showing what was stored rather than what was tapped.
     */
    fun toggleTranscription(enabled: Boolean) {
        viewModelScope.launch {
            _uiState.update { it.copy(settingsError = null) }
            try {
                val stored = apiService.request<TranscriptionSettings>(
                    "PATCH",
                    "/api/settings/transcription",
                    TranscriptionSettings(globalEnabled = enabled),
                )
                _uiState.update { it.applying(stored) }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(settingsError = e.message ?: "Failed to update transcription")
                }
            }
        }
    }

    fun toggleTranscriptionOptOut(allowed: Boolean) {
        viewModelScope.launch {
            _uiState.update { it.copy(settingsError = null) }
            try {
                val stored = apiService.request<TranscriptionSettings>(
                    "PATCH",
                    "/api/settings/transcription",
                    TranscriptionSettings(allowUserOptOut = allowed),
                )
                _uiState.update { it.applying(stored) }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(settingsError = e.message ?: "Failed to update opt-out setting")
                }
            }
        }
    }

    // ---- Report Categories ----

    fun loadReportCategories() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoadingCategories = true, categoriesError = null) }
            try {
                val response = apiService.request<ReportTypesResponse>(
                    "GET", "/api/settings/report-types",
                )
                _uiState.update {
                    it.copy(
                        reportCategories = response.reportTypes.filterNot { c -> c.isArchived },
                        isLoadingCategories = false,
                    )
                }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isLoadingCategories = false,
                        categoriesError = e.message ?: "Failed to load report categories",
                    )
                }
            }
        }
    }

    fun showAddCategoryDialog() {
        _uiState.update { it.copy(showAddCategoryDialog = true) }
    }

    fun dismissAddCategoryDialog() {
        _uiState.update { it.copy(showAddCategoryDialog = false) }
    }

    fun addReportCategory(name: String) {
        viewModelScope.launch {
            _uiState.update { it.copy(showAddCategoryDialog = false, categoriesError = null) }
            try {
                val request = CreateReportCategoryRequest(name = name)
                apiService.requestNoContent("POST", "/api/settings/report-types", request)
                loadReportCategories()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(categoriesError = e.message ?: "Failed to add category")
                }
            }
        }
    }

    fun deleteReportCategory(categoryId: String, confirmation: DeletionConfirmed) {
        confirmation.requireFor(AdminDeletion.REPORT_CATEGORY, categoryId)
        viewModelScope.launch {
            _uiState.update { it.copy(categoriesError = null) }
            try {
                apiService.requestNoContent("DELETE", "/api/settings/report-types/$categoryId")
                loadReportCategories()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(categoriesError = e.message ?: "Failed to delete category")
                }
            }
        }
    }

    // ---- Telephony Settings ----

    /**
     * Load the configured telephony provider.
     *
     * `GET /api/hubs/{id}/settings/telephony-provider` — the browsed hub's own
     * provider, as the desktop client reads it. `/api/settings/telephony` has never
     * existed and answers 404 on every verb, so this screen showed an empty
     * form however the hub was configured (#1724).
     *
     * The route answers a bare `null` when no provider has been configured yet,
     * which is the empty form and not an error.
     */
    fun loadTelephonySettings() {
        launchForHub {
            _uiState.update { it.copy(isLoadingTelephony = true, telephonyError = null) }
            try {
                val hubId = apiService.activeHubIdOrThrow()
                val stored = apiService.request<TelephonyProviderConfig?>(
                    "GET", apiService.hubPath(hubId, "/api/settings/telephony-provider"),
                )
                _uiState.update { it.applying(stored).copy(isLoadingTelephony = false, telephonyHubId = hubId) }
            } catch (e: Exception) {
                rethrowIfCancelled(e)
                _uiState.update {
                    it.copy(
                        isLoadingTelephony = false,
                        telephonyError = e.message ?: "Failed to load telephony settings",
                    )
                }
            }
        }
    }

    fun updateTelephonyProvider(provider: TelephonyProviderType) {
        _uiState.update { it.copy(telephonyProvider = provider) }
    }

    fun updateTelephonyAccountSid(value: String) {
        _uiState.update { it.copy(telephonyAccountSid = value) }
    }

    fun updateTelephonyAuthToken(value: String) {
        _uiState.update { it.copy(telephonyAuthToken = value) }
    }

    fun updateTelephonyPhoneNumber(value: String) {
        _uiState.update { it.copy(telephonyPhoneNumber = value) }
    }

    /**
     * Save the telephony provider.
     *
     * `POST /api/hubs/{id}/provider-setup/configure`, which is the only write path for a
     * provider: `PATCH /api/settings/telephony-provider` is mounted but answers
     * 400 "updateTelephonyProvider is deprecated — use POST
     * /provider-setup/configure which encrypts credentials at rest". The
     * credentials travel in the request's `credentials` map and the service
     * encrypts them before storing.
     *
     * It replaces the whole stored set, so nothing is sent unless [AdminUiState.canSaveTelephony].
     *
     * That route answers `{ ok: true }` rather than the stored provider, so the
     * screen re-reads it — which, for this screen, is the only way to see that
     * a credential was accepted.
     */
    fun saveTelephonySettings() {
        val state = _uiState.value
        if (!state.canSaveTelephony) return
        val hubId = saveTarget(state.telephonyHubId) ?: return _uiState.update {
            it.copy(telephonyError = it.telephonyError ?: "Failed to save telephony settings")
        }
        _uiState.update { it.copy(telephonyError = null) }
        launchForHub {
            try {
                apiService.requestNoContent(
                    "POST",
                    apiService.hubPath(hubId, "/api/provider-setup/configure"),
                    ConfigureProviderRequest(
                        provider = state.telephonyProvider,
                        credentials = mapOf(
                            "accountSid" to state.telephonyAccountSid,
                            "authToken" to state.telephonyAuthToken,
                        ),
                        phoneNumber = state.telephonyPhoneNumber.ifEmpty { null },
                    ),
                )
                val stored = apiService.request<TelephonyProviderConfig?>(
                    "GET", apiService.hubPath(hubId, "/api/settings/telephony-provider"),
                )
                _uiState.update { it.applying(stored) }
            } catch (e: Exception) {
                rethrowIfCancelled(e)
                _uiState.update {
                    it.copy(telephonyError = e.message ?: "Failed to save telephony settings")
                }
            }
        }
    }

    // ---- Call Settings ----

    fun loadCallSettings() {
        launchForHub {
            _uiState.update { it.copy(isLoadingCallSettings = true, callSettingsError = null) }
            try {
                val hubId = apiService.activeHubIdOrThrow()
                val stored = apiService.request<CallSettings>(
                    "GET", apiService.hubPath(hubId, "/api/settings/call"),
                )
                _uiState.update { it.applying(stored).copy(isLoadingCallSettings = false, callSettingsHubId = hubId) }
            } catch (e: Exception) {
                rethrowIfCancelled(e)
                _uiState.update {
                    it.copy(
                        isLoadingCallSettings = false,
                        callSettingsError = e.message ?: "Failed to load call settings",
                    )
                }
            }
        }
    }

    fun updateQueueTimeout(value: Int) {
        _uiState.update { it.copy(queueTimeoutSeconds = value) }
    }

    fun updateVoicemailMax(value: Int) {
        _uiState.update { it.copy(voicemailMaxSeconds = value) }
    }

    /**
     * Save the hub's two call settings.
     *
     * `PATCH`, the only write method the server mounts on this path
     * (`settings.patch('/call')`); the `PUT` sent here before answered 404, so
     * no call setting entered on Android has ever been stored. The route
     * answers with the settings after its own 30...300 clamp, so the response
     * is applied back onto the sliders.
     */
    fun saveCallSettings() {
        val state = _uiState.value
        val hubId = saveTarget(state.callSettingsHubId) ?: return _uiState.update {
            it.copy(callSettingsError = it.callSettingsError ?: "Failed to save call settings")
        }
        _uiState.update { it.copy(callSettingsError = null) }
        launchForHub {
            try {
                val stored = apiService.request<CallSettings>(
                    "PATCH",
                    apiService.hubPath(hubId, "/api/settings/call"),
                    CallSettings(
                        queueTimeoutSeconds = state.queueTimeoutSeconds,
                        voicemailMaxSeconds = state.voicemailMaxSeconds,
                    ),
                )
                _uiState.update { it.applying(stored) }
            } catch (e: Exception) {
                rethrowIfCancelled(e)
                _uiState.update {
                    it.copy(callSettingsError = e.message ?: "Failed to save call settings")
                }
            }
        }
    }

    // ---- IVR Languages ----

    fun loadIvrLanguages() {
        launchForHub {
            _uiState.update { it.copy(isLoadingIvrLanguages = true, ivrLanguagesError = null) }
            try {
                val hubId = apiService.activeHubIdOrThrow()
                val stored = apiService.request<IvrLanguages>(
                    "GET", apiService.hubPath(hubId, "/api/settings/ivr-languages"),
                )
                _uiState.update {
                    it.copy(
                        ivrEnabledLanguages = stored.enabledLanguages,
                        ivrHubId = hubId,
                        isLoadingIvrLanguages = false,
                    )
                }
            } catch (e: Exception) {
                rethrowIfCancelled(e)
                _uiState.update {
                    it.copy(
                        isLoadingIvrLanguages = false,
                        ivrLanguagesError = e.message ?: "Failed to load IVR languages",
                    )
                }
            }
        }
    }

    /**
     * Enable or disable one IVR language.
     *
     * Enabling appends, so a newly enabled language takes the last keypad
     * position instead of displacing the ones callers already know.
     */
    fun toggleIvrLanguage(code: String, enabled: Boolean) {
        _uiState.update { state ->
            val next = when {
                enabled && code !in state.ivrEnabledLanguages -> state.ivrEnabledLanguages + code
                !enabled -> state.ivrEnabledLanguages - code
                else -> state.ivrEnabledLanguages
            }
            state.copy(ivrEnabledLanguages = next)
        }
    }

    /**
     * Save the hub's IVR languages.
     *
     * `PATCH`, the only write method on this path; the `PUT` sent before
     * answered 404. The body is the ordered `enabledLanguages` array the server
     * stores — the `{"languages": {code: bool}}` map sent before is rejected
     * with 400 "expected array, received undefined" even on the right verb. The
     * route validates the list against the configured provider's voice catalog
     * and answers with what it stored, so the response is applied back.
     */
    fun saveIvrLanguages() {
        val state = _uiState.value
        val hubId = saveTarget(state.ivrHubId) ?: return _uiState.update {
            it.copy(ivrLanguagesError = it.ivrLanguagesError ?: "Failed to save IVR languages")
        }
        _uiState.update { it.copy(ivrLanguagesError = null) }
        launchForHub {
            try {
                val stored = apiService.request<IvrLanguages>(
                    "PATCH",
                    apiService.hubPath(hubId, "/api/settings/ivr-languages"),
                    IvrLanguages(enabledLanguages = state.ivrEnabledLanguages),
                )
                _uiState.update { it.copy(ivrEnabledLanguages = stored.enabledLanguages) }
            } catch (e: Exception) {
                rethrowIfCancelled(e)
                _uiState.update {
                    it.copy(ivrLanguagesError = e.message ?: "Failed to save IVR languages")
                }
            }
        }
    }

    // ---- Spam Settings ----

    fun loadSpamSettings() {
        launchForHub {
            _uiState.update { it.copy(isLoadingSpamSettings = true, spamSettingsError = null) }
            try {
                val hubId = apiService.activeHubIdOrThrow()
                val stored = apiService.request<SpamSettings>(
                    "GET", apiService.hubPath(hubId, "/api/settings/spam"),
                )
                _uiState.update { it.applying(stored).copy(isLoadingSpamSettings = false, spamHubId = hubId) }
            } catch (e: Exception) {
                rethrowIfCancelled(e)
                _uiState.update {
                    it.copy(
                        isLoadingSpamSettings = false,
                        spamSettingsError = e.message ?: "Failed to load spam settings",
                    )
                }
            }
        }
    }

    fun updateMaxCallsPerMinute(value: Int) {
        _uiState.update { it.copy(maxCallsPerMinute = value) }
    }

    fun updateBlockDuration(value: Int) {
        _uiState.update { it.copy(blockDurationMinutes = value) }
    }

    fun toggleVoiceCaptcha(enabled: Boolean) {
        _uiState.update { it.copy(voiceCaptchaEnabled = enabled) }
    }

    fun toggleRateLimit(enabled: Boolean) {
        _uiState.update { it.copy(rateLimitEnabled = enabled) }
    }

    /**
     * Save the hub's spam mitigation settings.
     *
     * `PATCH`, the only write method the server mounts on this path; the `PUT`
     * sent before answered 404. The route answers with the stored settings and
     * they are applied back onto the controls.
     */
    fun saveSpamSettings() {
        val state = _uiState.value
        val hubId = saveTarget(state.spamHubId) ?: return _uiState.update {
            it.copy(spamSettingsError = it.spamSettingsError ?: "Failed to save spam settings")
        }
        _uiState.update { it.copy(spamSettingsError = null) }
        launchForHub {
            try {
                val stored = apiService.request<SpamSettings>(
                    "PATCH",
                    apiService.hubPath(hubId, "/api/settings/spam"),
                    // The patch type, not `SpamSettings`: that one defaults `overLimitAction`, which
                    // `encodeDefaults` sends, resetting a choice this screen does not show (#1643).
                    SpamSettingsPatch(
                        blockDurationMinutes = state.blockDurationMinutes,
                        maxCallsPerMinute = state.maxCallsPerMinute,
                        rateLimitEnabled = state.rateLimitEnabled,
                        // See `applying(SpamSettings)` above: the generated
                        // property is `voiceCAPTCHAEnabled`, serialized as
                        // `voiceCaptchaEnabled`.
                        voiceCAPTCHAEnabled = state.voiceCaptchaEnabled,
                    ),
                )
                _uiState.update { it.applying(stored) }
            } catch (e: Exception) {
                rethrowIfCancelled(e)
                _uiState.update {
                    it.copy(spamSettingsError = e.message ?: "Failed to save spam settings")
                }
            }
        }
    }

    // ---- System Health ----

    fun loadSystemHealth() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoadingHealth = true, healthError = null) }
            try {
                val response = apiService.request<SystemHealth>(
                    "GET", "/api/system/health",
                )
                _uiState.update {
                    it.copy(systemHealth = response, isLoadingHealth = false)
                }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isLoadingHealth = false,
                        healthError = e.message ?: "Failed to load system health",
                    )
                }
            }
        }
    }

    fun loadErasureRequests() {
        launchForHub {
            _uiState.update { it.copy(isLoadingErasure = true, erasureError = null) }
            try {
                val response = apiService.request<ErasureRequestListResponse>(
                    "GET", apiService.hp("/api/erasure/requests"),
                )
                val requests = response.requests.map { request ->
                    ErasureRequestEntry(
                        id = request.id,
                        userId = request.userID,
                        status = request.status.value,
                        requestedAt = request.requestedAt,
                        executeAt = request.executeAt,
                        requestedBy = request.requestedBy,
                        justification = request.justification,
                        emergencyOverride = request.emergencyOverride,
                    )
                }
                _uiState.update {
                    it.copy(isLoadingErasure = false, erasureRequests = requests)
                }
            } catch (e: Exception) {
                rethrowIfCancelled(e)
                _uiState.update {
                    it.copy(
                        isLoadingErasure = false,
                        erasureError = e.message ?: "Failed to load erasure requests",
                    )
                }
            }
        }
    }

    fun showImmediateErasureDialog(userId: String) {
        _uiState.update {
            it.copy(
                showImmediateErasureDialog = userId,
                immediateErasureJustification = "",
            )
        }
    }

    fun dismissImmediateErasureDialog() {
        _uiState.update { it.copy(showImmediateErasureDialog = null, immediateErasureJustification = "") }
    }

    fun updateImmediateErasureJustification(value: String) {
        _uiState.update { it.copy(immediateErasureJustification = value) }
    }

    fun executeImmediateErasure() {
        viewModelScope.launch {
            val state = _uiState.value
            val userId = state.showImmediateErasureDialog ?: return@launch
            val justification = state.immediateErasureJustification.trim()

            if (justification.isEmpty()) {
                _uiState.update { it.copy(erasureError = "Justification is required") }
                return@launch
            }

            _uiState.update { it.copy(erasureError = null) }
            val hubId = apiService.activeHubIdOrNull()
            try {
                apiService.requestNoContent(
                    "POST",
                    apiService.hubPath(hubId, "/api/erasure/$userId"),
                    AdminErasureBody(justification = justification),
                )
                if (!isBrowsing(hubId)) return@launch
                _uiState.update {
                    it.copy(
                        showImmediateErasureDialog = null,
                        immediateErasureJustification = "",
                    )
                }
                loadErasureRequests()
            } catch (e: Exception) {
                if (!isBrowsing(hubId)) return@launch
                _uiState.update {
                    it.copy(erasureError = e.message ?: "Failed to execute erasure")
                }
            }
        }
    }

    fun remoteWipeDevice(userId: String, devicePubkey: String) {
        viewModelScope.launch {
            _uiState.update { it.copy(erasureError = null) }
            val hubId = apiService.activeHubIdOrNull()
            try {
                apiService.requestNoContent(
                    "POST",
                    apiService.hubPath(hubId, "/api/erasure/$userId/wipe-device/$devicePubkey"),
                )
                if (!isBrowsing(hubId)) return@launch
                loadErasureRequests()
            } catch (e: Exception) {
                if (!isBrowsing(hubId)) return@launch
                _uiState.update {
                    it.copy(erasureError = e.message ?: "Failed to send remote wipe")
                }
            }
        }
    }

    fun loadRetentionSettings() {
        // A save's own answer is this hub's newer state; a read racing it could return the older one.
        if (retentionSaveJob?.isActive == true) return
        retentionLoadJob?.cancel()
        retentionLoadJob = viewModelScope.launch {
            _uiState.update { it.copy(isLoadingRetention = true, retentionError = null) }
            try {
                val hubId = apiService.activeHubIdOrThrow()
                val rows = readRetention(hubId)
                _uiState.update {
                    it.copy(isLoadingRetention = false, retentionHubId = hubId, retentionCategories = rows)
                }
            } catch (e: CancellationException) {
                // A hub change or a newer load cancels this; each sets the screen itself.
                throw e
            } catch (e: Exception) {
                // A cancelled request can still end in its own failure, which is not this screen's.
                ensureActive()
                _uiState.update {
                    it.copy(
                        isLoadingRetention = false,
                        retentionCategories = emptyList(),
                        retentionError = e.message ?: "Failed to load retention settings",
                    )
                }
            }
        }
    }

    private suspend fun readRetention(hubId: String): List<RetentionCategoryEntry> =
        apiService.request<RetentionSettingsResponse>("GET", apiService.hubPath(hubId, "/api/retention")).toEntries()

    /** The hub's windows, or no rows when they cannot be read: none on screen that could be wrong. */
    private suspend fun readRetentionOrNone(hubId: String): List<RetentionCategoryEntry> =
        try {
            readRetention(hubId)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            emptyList()
        }

    fun updateRetentionDays(category: SharedRetentionFloorsResponseCategory, daysText: String) {
        _uiState.update { state ->
            if (!state.canEditRetention) return@update state
            val updated = state.retentionCategories.map { entry ->
                if (entry.category == category) entry.copy(daysText = daysText) else entry
            }
            state.copy(retentionCategories = updated)
        }
    }

    /**
     * Sends the changed windows only, so a category this admin did not touch keeps whatever
     * another admin has set since the screen was read.
     */
    fun saveRetentionSettings() {
        val state = _uiState.value
        if (!state.canSaveRetention) return
        // The rows go to the hub they were read from, and only while it is still the one browsed.
        val hubId = state.retentionHubId?.takeIf { it == activeHubState.activeHubId.value } ?: return
        val body = UpdateRetentionBody(
            settings = state.retentionCategories.filter { it.isChanged }.map { entry ->
                UpdateRetentionBodySetting(category = entry.category, retentionDays = checkNotNull(entry.days))
            },
        )
        _uiState.update { it.copy(isSavingRetention = true, retentionError = null) }
        retentionSaveJob = viewModelScope.launch {
            try {
                val saved = apiService.request<RetentionSettingsResponse>(
                    "PATCH", apiService.hubPath(hubId, "/api/retention"), body,
                )
                _uiState.update {
                    it.copy(isSavingRetention = false, retentionCategories = saved.toEntries())
                }
            } catch (e: CancellationException) {
                // Only a hub change cancels this, and it has already reset the screen for the next hub.
                throw e
            } catch (e: Exception) {
                ensureActive()
                // Only a 4xx says nothing was written. With no answer, or a server error, the hub
                // may hold the new windows, so the screen reads what it holds.
                val refused = e is ApiException && e.code in 400..499
                val held = if (refused) null else readRetentionOrNone(hubId)
                ensureActive()
                _uiState.update {
                    it.copy(
                        isSavingRetention = false,
                        retentionCategories = held ?: it.retentionCategories,
                        retentionError = e.message ?: "Failed to save retention settings",
                    )
                }
            }
        }
    }

    fun loadPlatformBans() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoadingPlatformBans = true, platformBansError = null) }
            try {
                val bansResponse = apiService.request<PlatformBanListResponse>("GET", "/api/admin/bans")
                _uiState.update {
                    it.copy(
                        isLoadingPlatformBans = false,
                        platformBans = bansResponse.bans,
                    )
                }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isLoadingPlatformBans = false,
                        platformBansError = e.message ?: "Failed to load platform bans",
                    )
                }
            }
        }
    }

    fun showAddPlatformBanDialog() {
        _uiState.update { it.copy(showAddPlatformBanDialog = true) }
    }

    fun dismissAddPlatformBanDialog() {
        _uiState.update { it.copy(showAddPlatformBanDialog = false) }
    }

    // A platform ban never carries the number (#2759). The number is blinded in the crate, the
    // server evaluates the blinded element under the scope's ban key without learning it, and
    // the crate finalizes the answer into the number's ban digest — the value the server
    // matches an inbound call against (`packages/crypto/src/ban_digest.rs`).

    /** The platform ban digest of one typed E.164 number. */
    private suspend fun platformBanDigest(phone: String): String {
        val blind = cryptoService.banDigestBlind(phone)
        val response = apiService.request<BanDigestEvaluateResponse>(
            "POST", "/api/admin/bans/evaluate",
            BanDigestEvaluateBody(blindedElements = listOf(blind.blindedElementHex)),
        )
        val evaluated = response.evaluatedElements.singleOrNull()
            ?: error("Ban evaluation returned ${response.evaluatedElements.size} elements for 1")
        return cryptoService.banDigestFinalize(phone, blind.blindHex, evaluated)
    }

    /** A typed number's ban digest under every scope (no `hubID` = the platform). */
    private suspend fun banLookups(phone: String): List<BanLookup> {
        val blind = cryptoService.banDigestBlind(phone)
        val response = apiService.request<SearchBansEvaluateResponse>(
            "POST", "/api/admin/bans/search/evaluate",
            SearchBansEvaluateBody(blindedElement = blind.blindedElementHex),
        )
        return response.evaluations.map {
            BanLookup(
                phoneHash = cryptoService.banDigestFinalize(phone, blind.blindHex, it.evaluatedElement),
                hubID = it.hubID,
            )
        }
    }

    /** A platform ban has no reader set to seal a reason to, so it carries none (#2191). */
    fun addPlatformBan(phone: String) {
        viewModelScope.launch {
            _uiState.update { it.copy(showAddPlatformBanDialog = false, platformBansError = null) }
            try {
                val body = CreatePlatformBanBody(phoneHash = platformBanDigest(phone.trim()))
                apiService.requestNoContent("POST", "/api/admin/bans", body)
                loadPlatformBans()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(platformBansError = e.message ?: "Failed to add platform ban")
                }
            }
        }
    }

    fun removePlatformBan(banId: String, confirmation: DeletionConfirmed) {
        confirmation.requireFor(AdminDeletion.PLATFORM_BAN, banId)
        viewModelScope.launch {
            _uiState.update { it.copy(platformBansError = null) }
            try {
                apiService.requestNoContent("DELETE", "/api/admin/bans/$banId")
                loadPlatformBans()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(platformBansError = e.message ?: "Failed to remove platform ban")
                }
            }
        }
    }

    /** Search every hub's and the platform's ban list for a typed number, by its per-scope digests. */
    fun searchPlatformBans(phone: String) {
        viewModelScope.launch {
            _uiState.update { it.copy(platformBansError = null) }
            try {
                val response = apiService.request<SearchBansResponse>(
                    "POST", "/api/admin/bans/search",
                    SearchBansBody(lookups = banLookups(phone.trim())),
                )
                _uiState.update {
                    it.copy(platformBanSearchResults = response.bans)
                }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(platformBansError = e.message ?: "Failed to search bans")
                }
            }
        }
    }

    /**
     * Promote a hub ban to platform scope. The number is entered again and digested under both
     * the source hub's key and the platform's: the server checks the hub digest against the
     * stored ban, so a mistyped number cannot ban someone else, and stores the platform digest.
     */
    fun promoteBanToPlatform(banId: String, sourceHubId: String, phone: String) {
        viewModelScope.launch {
            _uiState.update { it.copy(platformBansError = null) }
            try {
                val lookups = banLookups(phone.trim())
                val source = lookups.firstOrNull { it.hubID == sourceHubId }
                    ?: error("No ban key for hub $sourceHubId")
                val platform = lookups.firstOrNull { it.hubID == null }
                    ?: error("No platform ban key")
                apiService.requestNoContent(
                    "POST", "/api/admin/bans/promote",
                    PromoteBanBody(banID = banId, phoneHash = platform.phoneHash, sourcePhoneHash = source.phoneHash),
                )
                loadPlatformBans()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(platformBansError = e.message ?: "Failed to promote ban")
                }
            }
        }
    }

    fun setPlatformBanSearchQuery(query: String) {
        _uiState.update { it.copy(platformBanSearchQuery = query) }
    }
}

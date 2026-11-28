import Foundation

// MARK: - CallPreferenceViewModel

/// How the signed-in volunteer is rung, and the number the organisation holds for them.
///
/// Both are the SERVER's record (`GET /api/auth/me`) and are written back with
/// `PATCH /api/auth/me/profile`. Nothing is cached on the device: a volunteer who installs only
/// the mobile app used to be rung on the number an admin typed at invite time, with no way to see
/// it, correct it or choose to be rung in the app instead (#2193). A stale local copy of "what
/// you are rung on" is exactly the failure this replaces, so a change is shown only once the
/// server has accepted it.
///
/// `@MainActor` for the reason `ContactsViewModel` is: SwiftUI reads this `@Observable` state on
/// the main thread, so every write has to land there too.
@MainActor
@Observable
final class CallPreferenceViewModel {
    private let apiService: APIService

    /// Still waiting on the first answer from the server.
    var isLoading = true
    /// The server could not be asked: nothing below is known, and the screen offers a retry.
    var loadFailed = false
    /// The E.164 number the organisation holds for this volunteer; empty when none is held.
    var phone = ""
    var callPreference: SharedCallPreference = .phone
    /// Whether the deployment can ring this app (SIP). `browser` and `both` are offered only when
    /// it can; unknown counts as "cannot", never as "can".
    var inAppAvailable = false
    /// A change is in flight; the controls are disabled until the server answers.
    var isSaving = false
    /// The last save was refused or failed. Cleared by the next attempt.
    var saveFailed = false

    init(apiService: APIService) {
        self.apiService = apiService
    }

    /// `phone` and `both` dial the personal number; with none held, those choices ring nobody.
    var phoneRingsNobody: Bool {
        phone.isEmpty && callPreference != .browser
    }

    // MARK: - Load

    func load() async {
        isLoading = true
        loadFailed = false
        do {
            let me: MeResponse = try await apiService.request(method: "GET", path: "/api/auth/me")
            // In-app availability is a separate answer: failing to get it must not hide the number
            // or the current choice, and leaves the in-app options closed.
            let sip: TelephonyStatusResponse? = try? await apiService.request(
                method: "GET",
                path: "/api/telephony/sip-status"
            )
            phone = me.phone
            callPreference = me.callPreference
            inAppAvailable = sip?.available ?? false
        } catch is CancellationError {
            // The screen went away; nothing to report.
        } catch {
            loadFailed = true
        }
        isLoading = false
    }

    // MARK: - Save

    func select(_ preference: SharedCallPreference) async {
        let accepted = await save(Self.body(callPreference: preference))
        if accepted { callPreference = preference }
    }

    /// Correct the number. A blank number clears it.
    func savePhone(_ entered: String) async {
        let trimmed = entered.trimmingCharacters(in: .whitespacesAndNewlines)
        let accepted = await save(Self.body(phone: trimmed))
        if accepted { phone = trimmed }
    }

    func clearPhone() async {
        await savePhone("")
    }

    /// PATCH the profile. Returns whether the server accepted it; local state moves only then.
    private func save(_ body: ProfileUpdateBody) async -> Bool {
        guard !isSaving else { return false }
        isSaving = true
        saveFailed = false
        defer { isSaving = false }
        do {
            try await apiService.request(method: "PATCH", path: "/api/auth/me/profile", wireBody: body)
            return true
        } catch {
            saveFailed = true
            return false
        }
    }

    /// A `ProfileUpdateBody` naming only what changes; the generated type has no defaults, and a
    /// field left nil is omitted from the wire, so it is left alone on the server.
    private static func body(callPreference: SharedCallPreference? = nil, phone: String? = nil) -> ProfileUpdateBody {
        ProfileUpdateBody(
            callPreference: callPreference,
            name: nil,
            phone: phone,
            profileCompleted: nil,
            specializations: nil,
            spokenLanguages: nil,
            uiLanguage: nil
        )
    }
}

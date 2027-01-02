import Foundation

// MARK: - AuthStep

/// Steps in the login/onboarding flow.
/// V3 device key model: no device key to show. Create identity → set PIN → done.
enum AuthStep: Equatable {
    /// Initial login screen.
    case login
    /// User is setting their PIN (generates device keys atomically).
    case settingPIN
    /// Complete — ready to proceed to dashboard.
    case complete
}

// MARK: - AuthViewModel

/// View model for the login and onboarding flow. Manages the state machine for
/// identity creation and hub URL configuration. PIN handling is delegated to PINViewModel.
///
/// V3: No more device key display or import. Device keys are generated atomically with
/// PIN encryption. Multi-device support uses device linking (QR + ECDH) instead of
/// device key backup/import.
///
/// `@MainActor` (#1920 audit): SwiftUI reads this `@Observable` state on the main thread,
/// so every write has to land there too. Unisolated, each `async` method ran on the global
/// executor under Swift 5.9 and wrote state from a GCD worker mid-render — the data race
/// Thread Sanitizer reported in #1918, #2049 and #1811. Network calls still suspend off the
/// main thread inside the API layer; only the state changes are pinned here.
@MainActor
@Observable
final class AuthViewModel {
    private let authService: AuthService
    private let apiService: APIService
    let inviteEnrollment: InviteEnrollmentService

    /// Current step in the auth flow.
    var currentStep: AuthStep = .login

    /// Hub URL text field value.
    var hubURL: String = ""

    /// Error to display to the user.
    var errorMessage: String?

    /// Whether an async operation is in progress.
    var isLoading: Bool = false

    init(authService: AuthService, apiService: APIService, inviteEnrollment: InviteEnrollmentService) {
        self.authService = authService
        self.apiService = apiService
        self.inviteEnrollment = inviteEnrollment
        self.hubURL = authService.hubURL ?? ""
    }

    // MARK: - Create New Identity

    /// Validate the hub URL and the invite (when one was entered), then proceed to PIN set.
    /// In the v3 model, device key generation happens atomically with PIN encryption
    /// inside PINViewModel — no device key display step. The invite is redeemed after
    /// that, because redeeming signs with the device key the PIN screen creates.
    ///
    /// A bad invite stops here, before any key exists, so a refused code leaves nothing
    /// behind on the device.
    func createNewIdentity() async {
        errorMessage = nil
        guard await validateAndStoreHubURL() else { return }

        isLoading = true
        let inviteError = await inviteEnrollment.validate()
        isLoading = false
        if let inviteError {
            errorMessage = inviteError
            return
        }
        currentStep = .settingPIN
    }

    // MARK: - Invite Input

    /// An invite link names the hub it came from. Offer that hub by filling an empty hub
    /// field, as soon as the link is pasted, so it is on screen before anything is sent to
    /// it. A hub the user already typed is never replaced: a link is whoever sent it, and
    /// the typed hub is the one the user chose to trust.
    func inviteInputChanged() {
        errorMessage = nil
        guard hubURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let linkedHub = InviteCodeParser.parse(inviteEnrollment.input)?.hubURL
        else { return }
        hubURL = linkedHub
    }

    // MARK: - Hub URL

    /// The user is editing the hub field: whatever the last attempt said about the hub or
    /// the invite no longer describes what is on screen, so stop showing it (#2677, #1307).
    func hubURLChanged() {
        errorMessage = nil
    }

    /// Validate hub URL format, persist it, and test connectivity.
    /// Returns true if the hub is reachable, false otherwise (sets errorMessage).
    @discardableResult
    private func validateAndStoreHubURL() async -> Bool {
        let trimmed = hubURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            errorMessage = NSLocalizedString("error_hub_url_empty", comment: "Please enter the hub URL")
            return false
        }

        do {
            try apiService.configure(hubURLString: trimmed)
            try authService.setHubURL(apiService.baseURL?.absoluteString ?? trimmed)
        } catch {
            errorMessage = error.localizedDescription
            return false
        }

        #if UI_TESTING
        // Skip connectivity check in test mode (XCUITests use fake hub URLs)
        if ProcessInfo.processInfo.arguments.contains("--test-skip-hub-validation") {
            return true
        }
        #endif

        // Test actual connectivity
        isLoading = true
        let reachable = await apiService.validateConnection()
        isLoading = false

        if !reachable {
            errorMessage = NSLocalizedString(
                "error_hub_unreachable",
                comment: "Could not connect to the hub. Check the URL and try again."
            )
            return false
        }

        return true
    }

    // MARK: - Reset

    /// Reset the view model to the initial login state.
    func reset() {
        currentStep = .login
        errorMessage = nil
        isLoading = false
    }
}

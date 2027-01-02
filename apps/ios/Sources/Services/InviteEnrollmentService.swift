import Foundation

// MARK: - ParsedInvite

/// An invite code read out of whatever the user typed, pasted or tapped.
struct ParsedInvite: Equatable {
    /// The invite code, lowercased (the server compares the canonical UUID form).
    let code: String
    /// The hub the link came from (its http(s) origin), when the input was a link.
    let hubURL: String?
    /// The inviter's verified hub-chain head the link carries (#3133, wire spec §5.7):
    /// the trusted anchor this device verifies the hub's chain against. `nil` for a
    /// bare code, which verifies on first use.
    var anchor: InviteAnchor? = nil
}

/// The invite link's anchor names another hub than the one the server's validation of
/// its code named (#3975, wire spec §5.7). Refused before anything is pinned.
struct InviteHubMismatch: Error {}

/// An invite link carries an anchor but no hub-chain service is attached to pin it
/// with. Fails closed (#3975): a link the inviter anchored never redeems unpinned.
struct InviteAnchorUnpinnable: Error {}

/// Two anchors are the same anchor when hub, seq and hash agree.
extension InviteAnchor: Equatable {
    static func == (lhs: InviteAnchor, rhs: InviteAnchor) -> Bool {
        lhs.hub == rhs.hub && lhs.seq == rhs.seq && lhs.hash == rhs.hash
    }
}

// MARK: - InviteCodeParser

enum InviteCodeParser {
    /// Accepts a bare invite code, an invite link carrying it as `?code=` (what the
    /// admin's "copy invite link" produces, `https://<hub>/onboarding?code=<uuid>`), or a
    /// `llamenos://hub-invite?token=` deep link. Anything else is not an invite — a link
    /// whose `anchor` is present but malformed included: it is refused, never redeemed as
    /// a bare code (#3975).
    static func parse(_ input: String) -> ParsedInvite? {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let code = asInviteCode(trimmed) { return ParsedInvite(code: code, hubURL: nil) }

        guard let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased()
        else { return nil }
        let items = components.queryItems ?? []

        switch scheme {
        case "https", "http":
            guard let value = items.first(where: { $0.name == "code" })?.value,
                  let code = asInviteCode(value),
                  let host = components.host
            else { return nil }
            let port = components.port.map { ":\($0)" } ?? ""
            guard case .valid(let anchor) = linkAnchor(items) else { return nil }
            return ParsedInvite(code: code, hubURL: "\(scheme)://\(host)\(port)", anchor: anchor)
        case "llamenos":
            guard components.host == "hub-invite",
                  let value = items.first(where: { $0.name == "token" || $0.name == "code" })?.value,
                  let code = asInviteCode(value),
                  case .valid(let anchor) = linkAnchor(items)
            else { return nil }
            return ParsedInvite(code: code, hubURL: nil, anchor: anchor)
        default:
            return nil
        }
    }

    /// The link an admin hands a volunteer, the shape `parse` reads back and desktop's
    /// `buildInviteLink` writes: the hub's own address, the code, and — out of band from
    /// the server — the inviter's anchor (`anchor=<hub>.<seq>.<hash>`, §5.7).
    static func link(code: String, hubURL: URL, anchor: InviteAnchor?) -> String? {
        guard var components = URLComponents(url: hubURL, resolvingAgainstBaseURL: false) else { return nil }
        components.path = "/onboarding"
        var items = [URLQueryItem(name: "code", value: code)]
        if let anchor {
            items.append(URLQueryItem(name: "anchor", value: "\(anchor.hub).\(anchor.seq).\(anchor.hash)"))
        }
        components.queryItems = items
        return components.string
    }

    /// What a link's `anchor` parameter holds: none, a well-formed anchor, or one that
    /// does not parse (empty, repeated, or not the shape).
    private enum LinkAnchor {
        case valid(InviteAnchor?)
        case malformed
    }

    /// `anchor=<hub>.<seq>.<hash>` — the shape all three clients write and read.
    private static func linkAnchor(_ items: [URLQueryItem]) -> LinkAnchor {
        let given = items.filter { $0.name == "anchor" }
        guard !given.isEmpty else { return .valid(nil) }
        guard given.count == 1, let raw = given[0].value else { return .malformed }
        let parts = raw.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 3,
              parts[0].range(of: #"^[0-9a-z][0-9a-z-]{0,63}$"#, options: .regularExpression) != nil,
              parts[1].range(of: #"^[1-9][0-9]{0,15}$"#, options: .regularExpression) != nil,
              let seq = Int(parts[1]),
              parts[2].range(of: #"^[0-9a-f]{64}$"#, options: .regularExpression) != nil
        else { return .malformed }
        return .valid(InviteAnchor(hash: parts[2], hub: parts[0], seq: seq))
    }

    private static func asInviteCode(_ value: String) -> String? {
        guard let uuid = UUID(uuidString: value) else { return nil }
        let canonical = uuid.uuidString.lowercased()
        return canonical == value.lowercased() ? canonical : nil
    }
}

// MARK: - InviteEnrollmentService

/// Enrolment by invite: Login (validate) → PIN set (creates the device keys) → redeem.
///
/// The invite has to outlive three screens, and redeeming needs the device keys the PIN
/// screen creates, so this lives on `AppState` rather than on any one view model.
///
/// It grants nothing. Membership, and the roles that come with it, are written by the
/// server from the hub the invite names; this service only presents the invite and the
/// device's signature over the request.
@MainActor
@Observable
final class InviteEnrollmentService {
    private static let redeemPath = "/api/invites/redeem"

    private let apiService: APIService
    private let cryptoService: CryptoService

    /// What the login screen's invite field holds. A deep link fills it too.
    var input: String = ""

    /// A `llamenos://hub-invite` deep link arrived — tapped in a message, or the
    /// redirect the browser invite page's "Open in app" sends (#2385). The whole link
    /// fills the field, its `anchor` included, so validating it runs the same
    /// parse-then-check-the-hub path as a pasted link (#3975, wire spec §5.7): dropping
    /// the anchor here would leave an anchored invite to trust on first use. A link
    /// that does not parse — a damaged or repeated anchor included — fills the field
    /// too, so validating it tells the user it was refused rather than dropping it.
    func receive(deepLink url: URL) {
        input = url.absoluteString
    }

    /// The validated invite waiting to be redeemed, nil when there is none.
    private(set) var code: String?
    /// The anchor the validated invite's link carried, if it was a link (#3133).
    private(set) var anchor: InviteAnchor?
    /// The hub the server's validation says the code admits into (#3975). The link's
    /// anchor is pinned only for this hub.
    private(set) var validatedHubID: String?

    /// Whether a redemption request is in flight.
    private(set) var isRedeeming = false

    /// Why the last redemption failed, localized. Cleared when a new attempt starts.
    private(set) var redeemError: String?

    /// The last redemption's outcome never reached the device, so the request may have landed.
    private var outcomeUnknown = false

    init(apiService: APIService, cryptoService: CryptoService) {
        self.apiService = apiService
        self.cryptoService = cryptoService
    }

    /// Whether an invite was validated and still has to be redeemed.
    var hasPendingInvite: Bool { code != nil }

    // MARK: - Validate

    /// Check the entered invite against the configured hub before any key exists.
    ///
    /// An empty field means no invite: returns nil and leaves `code` unset. Returns a
    /// localized message when the input cannot be redeemed, nil when it can.
    func validate() async -> String? {
        code = nil
        anchor = nil
        validatedHubID = nil
        redeemError = nil
        outcomeUnknown = false

        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard let parsed = InviteCodeParser.parse(trimmed) else {
            return NSLocalizedString("onboarding_invalid_code", comment: "Invalid invite code")
        }

        do {
            let result: InviteValidationResponse = try await apiService.publicRequest(
                method: "GET", path: "/api/invites/validate/\(parsed.code)"
            )
            if result.valid {
                // A link pairing this code with another hub's anchor is refused before
                // anything is pinned (#3975, wire spec §5.7): pinned, it would make a
                // fresh device see that other hub as forked until it is wiped. A
                // validation naming no hub cannot confirm the anchor either.
                if let linkAnchor = parsed.anchor, linkAnchor.hub != result.hubID {
                    return Self.message(for: InviteHubMismatch(), validating: true)
                }
                code = parsed.code
                anchor = parsed.anchor
                validatedHubID = result.hubID
                return nil
            }
            switch result.error {
            case .expired:
                return NSLocalizedString("onboarding_expired", comment: "This invite has expired")
            case .alreadyUsed:
                return NSLocalizedString("onboarding_already_used", comment: "This invite has already been used")
            case .notFound, .none:
                return NSLocalizedString("onboarding_invalid_code", comment: "Invalid invite code")
            }
        } catch {
            return Self.message(for: error, validating: true)
        }
    }

    // MARK: - Redeem

    /// Redeem the validated invite with the device keys just created.
    ///
    /// Returns true once the device is a hub member, or when there was no invite to redeem.
    /// On false, `redeemError` says why and the invite stays pending for a retry.
    @discardableResult
    func redeem() async -> Bool {
        guard let code else { return true }
        guard !isRedeeming else { return false }
        // Read once, before any await: a new link validated while this redemption is
        // suspended must never mix its anchor or hub into this one (#3975).
        let linkAnchor = anchor
        let linkHubID = validatedHubID
        isRedeeming = true
        redeemError = nil
        defer { isRedeeming = false }
        let earlierOutcomeUnknown = outcomeUnknown

        do {
            let token = try cryptoService.createAuthToken(method: "POST", path: Self.redeemPath)
            let body = RedeemInviteBody(
                code: code,
                nonce: token.nonce,
                pubkey: token.pubkey,
                timestamp: Double(token.timestamp),
                token: token.token
            )
            // The link's anchor becomes this device's trusted anchor (#3133, wire spec
            // §5.7) before the redemption is sent. The device's keys exist by now and the
            // user can carry on after any answer, a refusal or none included, so the
            // answer never decides whether the link's hub is left to first use. A bare
            // code has no anchor and verifies on first use.
            // Pinned only for the hub the validation named, and never skipped: without a
            // chain service to pin with, the redemption is not sent (#3975).
            var hubChain: HubChainService?
            if let linkAnchor {
                guard linkAnchor.hub == linkHubID else { throw InviteHubMismatch() }
                guard let chain = apiService.hubChain else { throw InviteAnchorUnpinnable() }
                try await chain.trustInviteAnchor(linkAnchor)
                hubChain = chain
            }
            let redeemed: RedeemInviteResponse = try await apiService.publicRequest(
                method: "POST", path: Self.redeemPath, wireBody: body
            )
            // Admitted to another hub than the link names: refused, and the anchor is
            // pinned for that hub too. The inviter vouched for one chain only, and the
            // other hub's chain cannot contain that link, so it stays a fork after the
            // error screen is gone, never taken on first use.
            if let linkAnchor, let hubChain, linkAnchor.hub != redeemed.hubID {
                try await hubChain.trustInviteAnchor(InviteAnchor(hash: linkAnchor.hash, hub: redeemed.hubID, seq: linkAnchor.seq))
                throw HubChainService.AnchorFork(description: "invite anchor names another hub")
            }
            finish()
            return true
        } catch {
            outcomeUnknown = Self.isAmbiguous(error)
            if earlierOutcomeUnknown, await refusedBecauseAlreadyEnrolled(error) {
                finish()
                return true
            }
            redeemError = Self.message(for: error, validating: false)
            return false
        }
    }

    /// A redemption that lands but whose response never arrives leaves the invite used. The
    /// retry is then refused as a used invite although the device is already a member, so
    /// before reporting that, ask the hub: it only answers a signed request from a user it
    /// knows.
    private func refusedBecauseAlreadyEnrolled(_ error: Error) async -> Bool {
        guard case APIError.requestFailed(let status, _) = error, status == 400 else { return false }
        do {
            let _: HubsListResponse = try await apiService.request(method: "GET", path: "/api/hubs", body: nil)
            return true
        } catch {
            return false
        }
    }

    // MARK: - Lifecycle

    /// The user chose to continue without enrolling: forget the invite.
    func abandon() {
        reset()
    }

    /// Forget the invite and its state (enrolment done, logout, wipe).
    func reset() {
        input = ""
        code = nil
        anchor = nil
        validatedHubID = nil
        isRedeeming = false
        redeemError = nil
        outcomeUnknown = false
    }

    private func finish() {
        input = ""
        code = nil
        redeemError = nil
        outcomeUnknown = false
    }

    // MARK: - Errors

    /// A transport failure or a 5xx: the hub could not answer, which says nothing about the
    /// invite. A 5xx also leaves a redemption's outcome unknown.
    private static func isAmbiguous(_ error: Error) -> Bool {
        switch error {
        case APIError.networkError:
            return true
        case APIError.requestFailed(let status, _):
            return status >= 500
        default:
            return false
        }
    }

    /// The message for a failed invite call.
    ///
    /// A throttled or unreachable hub is not a judgement on the invite. Validation is rate
    /// limited per client address (`apps/worker/routes/invites.ts`), so answering that 429
    /// with "Invalid invite code" would blame a code the server never read, and retyping it
    /// would spend more of the same allowance.
    static func message(for error: Error, validating: Bool) -> String {
        switch error {
        case is InviteHubMismatch:
            return NSLocalizedString("onboarding_invite_hub_mismatch", comment: "The invite link doesn't match the hub its code is for")
        case APIError.networkError:
            return validating
                ? NSLocalizedString("onboarding_validation_unavailable", comment: "Couldn't validate your invite right now")
                : NSLocalizedString("enroll_error_network", comment: "Couldn't reach the hub")
        case APIError.requestFailed(let status, _) where status == 429:
            return NSLocalizedString("enroll_error_rate_limited", comment: "Too many attempts")
        case APIError.requestFailed(let status, _) where status >= 500:
            return validating
                ? NSLocalizedString("onboarding_validation_unavailable", comment: "Couldn't validate your invite right now")
                : NSLocalizedString("enroll_error_network", comment: "Couldn't reach the hub")
        case APIError.requestFailed(let status, _) where !validating && status == 400:
            // The claim found the invite expired or already used; ask the hub for another.
            return NSLocalizedString("enroll_error_expired", comment: "This invite has expired or was already used")
        default:
            return validating
                ? NSLocalizedString("onboarding_invalid_code", comment: "Invalid invite code")
                : NSLocalizedString("enroll_error_unknown", comment: "Something went wrong while enrolling")
        }
    }
}

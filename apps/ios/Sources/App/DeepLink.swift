import Foundation

// MARK: - DeepLink

/// Where a notification tap or a `llamenos://` link leads (#4301): the tab it belongs to and,
/// when there is one, the screen over it — an item, or a screen no tab shows.
enum DeepLink: Hashable, Sendable, Identifiable {
    case dashboard
    case notes(id: String?)
    case cases(id: String?)
    case conversations(id: String?)
    case reports(id: String?)
    case calls(id: String?)
    case shifts
    case settings
    case admin

    var id: Self { self }

    var tab: Tab {
        switch self {
        case .dashboard, .reports, .calls: return .dashboard
        case .notes: return .notes
        case .cases: return .cases
        case .conversations: return .conversations
        case .shifts: return .shifts
        case .settings, .admin: return .settings
        }
    }

    /// Whether the destination is a screen over its tab rather than the tab itself.
    var presentsScreen: Bool {
        switch self {
        case .notes(let id), .cases(let id), .conversations(let id): return id != nil
        case .reports, .calls, .admin: return true
        case .dashboard, .shifts, .settings: return false
        }
    }

    /// The same destination without its item, for an item that cannot be opened here.
    var withoutItem: DeepLink {
        switch self {
        case .notes: return .notes(id: nil)
        case .cases: return .cases(id: nil)
        case .conversations: return .conversations(id: nil)
        case .reports: return .reports(id: nil)
        case .calls: return .calls(id: nil)
        case .dashboard, .shifts, .settings, .admin: return self
        }
    }

    /// A `llamenos://` link to a screen. Nil for any other URL, including the links that are
    /// not screens (`hub-invite`, `oauth`).
    init?(url: URL) {
        guard url.scheme == "llamenos" else { return nil }
        // The whole decoded path, so that `a/b`, encoded or not, is no id rather than `a`.
        let id = Self.itemID(String(url.path.drop { $0 == "/" }))
        switch url.host {
        case "cases": self = .cases(id: id)
        case "notes": self = .notes(id: id)
        case "calls": self = .calls(id: id)
        case "conversations": self = .conversations(id: id)
        case "reports": self = .reports(id: id)
        case "settings": self = .settings
        case "admin": self = .admin
        default: return nil
        }
    }

    /// Where a tapped notification leads, from the `deepLinkType` and `deepLinkEntityId` the
    /// notification service extension wrote (`PushNotificationContent`).
    init?(notificationType: String, entityId: String?) {
        let id = Self.itemID(entityId)
        switch notificationType {
        // The entity of a ringing call is its push reference, not a call record: the
        // dashboard is where a ringing call is answered.
        case "incoming_call": self = .dashboard
        case "call", "voicemail": self = .calls(id: id)
        // The one assignment the server pushes is a conversation's.
        case "message", "conversation", "assignment": self = .conversations(id: id)
        case "shift_reminder": self = .shifts
        case "note": self = .notes(id: id)
        case "report": self = .reports(id: id)
        case "case": self = .cases(id: id)
        default: return nil
        }
    }

    /// An item id goes into a request path, and a link can come from anywhere, so one that
    /// is not a single plain path segment is no id at all.
    private static func itemID(_ candidate: String?) -> String? {
        guard let candidate, !candidate.isEmpty, candidate != ".", candidate != "..",
              candidate.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "-_.:".contains($0)) })
        else { return nil }
        return candidate
    }
}

// MARK: - PendingDeepLink

/// A tap or link that has not been shown yet. It waits here while the app is locked.
struct PendingDeepLink: Equatable, Sendable {
    let link: DeepLink
    /// The hub a tapped notification named. Only a tap carries one: a link never does.
    var hubId: String?

    /// The destination to open, after switching to the tapped hub if this user belongs to it.
    ///
    /// The one place a tap changes the active hub. For a hub the user does not belong to (or
    /// that cannot be confirmed) the hub stays, and the item — which lives in the other hub —
    /// is dropped from the destination.
    @MainActor
    func follow(hubContext: HubContext, membership: HubMembershipService) async -> DeepLink {
        guard let hubId, hubId != hubContext.activeHubId else { return link }
        // The list may not have loaded yet, or may predate the hub.
        if !membership.memberHubs.contains(where: { $0.id == hubId }) {
            await membership.loadMembership()
        }
        guard !Task.isCancelled, membership.memberHubs.contains(where: { $0.id == hubId }) else {
            return link.withoutItem
        }
        hubContext.setActiveHub(hubId)
        return link
    }
}

// MARK: - LinkedItemLoadFailure

/// Why a linked item could not be loaded, where its view model had already turned the
/// error into its message.
struct LinkedItemLoadFailure: LocalizedError {
    let errorDescription: String?
}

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
    /// The open incidents of every member hub. Only the incident push and banner lead here:
    /// there is no link to it.
    case incidents

    var id: Self { self }

    /// The tab the destination belongs to. Nil for the incident view, which is over any tab.
    var tab: Tab? {
        switch self {
        case .dashboard, .reports, .calls: return .dashboard
        case .notes: return .notes
        case .cases: return .cases
        case .conversations: return .conversations
        case .shifts: return .shifts
        case .settings, .admin: return .settings
        case .incidents: return nil
        }
    }

    /// Whether the destination is a ``LinkedScreenView`` over its tab. The incident view is
    /// not one: it is a sheet of its own.
    var presentsScreen: Bool {
        switch self {
        case .notes(let id), .cases(let id), .conversations(let id): return id != nil
        case .reports, .calls, .admin: return true
        case .dashboard, .shifts, .settings, .incidents: return false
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
        case .dashboard, .shifts, .settings, .admin, .incidents: return self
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
struct PendingDeepLink: Hashable, Sendable {
    let link: DeepLink
    /// The hub a tapped notification named. Only a tap carries one: a link never does.
    var hubId: String?
}

// MARK: - FollowedDeepLink

/// What following a ``PendingDeepLink`` leads to (`Router.followPendingDeepLink`).
enum FollowedDeepLink: Hashable, Sendable, Identifiable {
    case link(DeepLink)
    /// The hub list could not be loaded, so the tapped hub could not be confirmed. The hub
    /// stays, and the tap is kept whole to be tried again.
    case hubUnconfirmed(PendingDeepLink)

    var id: Self { self }
}

// MARK: - LinkedItemLoadFailure

/// Why a linked item could not be loaded, where its view model had already turned the
/// error into its message.
struct LinkedItemLoadFailure: LocalizedError {
    let errorDescription: String?
}

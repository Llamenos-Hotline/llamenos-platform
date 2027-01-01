import SwiftUI

// MARK: - Route

/// The screens of the sign-in stack. Destinations inside the signed-in app are ``DeepLink``s.
enum Route: Hashable {
    /// Login screen: hub URL entry, create identity or link device.
    case login
    /// PIN set: user creates a new PIN (generates device keys atomically).
    case pinSet
    /// PIN unlock: user enters their PIN to unlock stored identity.
    case pinUnlock
    /// Main dashboard: shift status, active calls, recent notes.
    case dashboard
}

// MARK: - Router

/// Navigation coordinator using `@Observable`. Manages a navigation stack path
/// and provides methods for common navigation transitions. The router observes
/// the AppState's auth status and resets the stack when the auth state changes
/// (e.g., lock → unlock, logout).
///
/// `@MainActor` (#1920 audit): `NavigationStack(path:)` binds to `path` on the main thread,
/// and every caller — views and the notification-tap handler, which already hopped — runs
/// there. Isolation turns that convention into a compile-time guarantee.
@MainActor
@Observable
final class Router {
    /// The current navigation path for NavigationStack.
    var path: [Route] = []

    /// The root route, determined by auth status. Not part of the path stack.
    var rootRoute: Route = .login

    /// Where the last notification tap or `llamenos://` link leads, until `MainTabView`
    /// shows it (#4301). Kept across a lock, so it opens after unlock.
    var pendingDeepLink: PendingDeepLink?

    // MARK: - Deep Links

    /// Open `link` as soon as the signed-in app is on screen. `hubId` is the hub a tapped
    /// notification named.
    func open(_ link: DeepLink, hubId: String? = nil) {
        pendingDeepLink = PendingDeepLink(link: link, hubId: hubId)
    }

    // MARK: - Navigation

    /// Push a new route onto the navigation stack.
    func navigate(to route: Route) {
        path.append(route)
    }

    /// Pop the top route from the stack.
    func goBack() {
        if !path.isEmpty {
            path.removeLast()
        }
    }

    /// Pop to the root of the navigation stack.
    func popToRoot() {
        path.removeAll()
    }

    /// Replace the entire stack with a single route.
    func replaceStack(with route: Route) {
        path = [route]
    }

    /// Reset navigation to match the current auth status.
    func resetForAuthStatus(_ status: AuthStatus) {
        path.removeAll()
        switch status {
        case .unauthenticated:
            rootRoute = .login
            // A tap or link for an identity that is gone leads nowhere for the next one.
            pendingDeepLink = nil
        case .locked:
            rootRoute = .pinUnlock
        case .unlocked:
            rootRoute = .dashboard
        }
    }

    // MARK: - Auth Flow Navigation

    /// Navigate to PIN set (creates device keys atomically with PIN encryption).
    func showPINSet() {
        navigate(to: .pinSet)
    }

    /// Navigate to dashboard after successful unlock or onboarding.
    func showDashboard() {
        popToRoot()
        rootRoute = .dashboard
    }

    /// Navigate to PIN unlock (e.g., after background lock).
    func showPINUnlock() {
        popToRoot()
        rootRoute = .pinUnlock
    }

    /// Navigate to login (e.g., after logout).
    func showLogin() {
        popToRoot()
        rootRoute = .login
    }
}

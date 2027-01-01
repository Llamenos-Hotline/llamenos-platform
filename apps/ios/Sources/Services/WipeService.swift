import Foundation
import UserNotifications

/// Every place this app keeps something that belongs to the identity on this device, in the
/// order ``WipeService/wipeAll(keepingEnrolment:)`` clears them (#4295).
///
/// This is the one list. Logout, the PIN limit, a panic wipe and a remote wipe all clear
/// exactly these, so a store missing here is missing from all of them. Add a case for a new
/// store: the switch in ``WipeService`` and the ones in `IdentityRemovalTests` stop compiling
/// until it is cleared, seeded and checked on every path.
enum IdentityStore: CaseIterable {
    /// What the app holds in memory for the signed-in user, and the tasks that refill it
    /// (`AppState`). First, so nothing still running can write back what a later step removes.
    case session
    /// The relay socket, its server and its hubs.
    case relay
    /// The signed-in user's permissions, and the refresh that keeps them.
    case permissions
    /// Device keys, PIN data, hub URL, hub chains, wake key: every Keychain item.
    case keychain
    /// The SIP accounts, credentials and calls.
    case calling
    /// The wake key's in-memory state and the device registration it retries.
    case wakeKey
    /// Notifications on the lock screen and those still to be shown: they name the identity's
    /// hubs. After ``wakeKey``, without which no further push can be opened into one.
    case notifications
    /// Writes waiting for the network.
    case offlineQueue
    case crashLogs
    /// Certificate-pin events queued for the hub being left.
    case securityEvents
    case responseCache
    case cookies
    /// Everything in the temporary, Caches, Application Support and Documents directories.
    case files
    /// All of UserDefaults.
    case preferences
    /// The device secrets, event keys and keyring in Rust memory. Last: a lock that cannot
    /// clear them ends the process (#4065), so every deletion must already have run.
    case cryptoSession
}

/// What a wipe asks of the system's notification center.
protocol NotificationClearing {
    func removeAllDeliveredNotifications()
    func removeAllPendingNotificationRequests()
}

extension UNUserNotificationCenter: NotificationClearing {}

/// Removes an identity from this device: the single path behind logout, the PIN limit, a
/// panic wipe and a remote wipe.
///
/// `@MainActor` (#1920 audit): it disconnects the main-actor `WebSocketService`, and its
/// callers, `AuthService` and `AppState`, run there.
@MainActor
final class WipeService {
    private let keychainService: KeychainService
    private let cryptoService: CryptoService
    private let wakeKeyService: WakeKeyService
    private let offlineQueue: OfflineQueue
    private let crashReportingService: CrashReportingService
    private let webSocketService: WebSocketService
    private let linphoneService: LinphoneService
    private let authMeLoader: AuthMeLoader
    private let permissionService: PermissionService

    /// Clears ``IdentityStore/session``. `AppState` owns those tasks and services, and sets
    /// this when it builds the service.
    var endSession: () -> Void = {}

    /// Holds ``IdentityStore/notifications``. Tests pass their own: the system's accepts nothing
    /// until the user has allowed notifications.
    var notificationCenter: any NotificationClearing = UNUserNotificationCenter.current()

    init(
        keychainService: KeychainService,
        cryptoService: CryptoService,
        wakeKeyService: WakeKeyService,
        offlineQueue: OfflineQueue,
        crashReportingService: CrashReportingService,
        webSocketService: WebSocketService,
        linphoneService: LinphoneService,
        authMeLoader: AuthMeLoader,
        permissionService: PermissionService
    ) {
        self.keychainService = keychainService
        self.cryptoService = cryptoService
        self.wakeKeyService = wakeKeyService
        self.offlineQueue = offlineQueue
        self.crashReportingService = crashReportingService
        self.webSocketService = webSocketService
        self.linphoneService = linphoneService
        self.authMeLoader = authMeLoader
        self.permissionService = permissionService
    }

    /// Clear every ``IdentityStore``.
    ///
    /// Answers whether the Keychain delete took (it is tried twice). When it did not, the
    /// PIN-encrypted keys are still on the device: the caller tells the user, and never
    /// reports the wipe as done (#4065). A ``PendingWipe`` marker then refuses every unlock,
    /// and each launch and unlock attempt retries the delete. Every other step runs either way.
    ///
    /// - Parameter keepingEnrolment: an owed wipe met while a new identity is being created
    ///   leaves ``IdentityStore/session`` alone: nobody is signed in, and it holds the hub and
    ///   the invite the user has just entered.
    @discardableResult
    func wipeAll(keepingEnrolment: Bool = false) -> Bool {
        var keychainCleared = true
        for store in IdentityStore.allCases where !(keepingEnrolment && store == .session) {
            switch store {
            case .session:
                endSession()
            case .relay:
                webSocketService.disconnect()
            case .permissions:
                // The refresh's keys are about to go: it could only fail for ever.
                authMeLoader.cancel()
                permissionService.clear()
            case .keychain:
                // Until this takes, a marker refuses every unlock and the next launch retries it.
                keychainCleared = keychainService.deleteAllForWipe()
            case .calling:
                // Before the files: the running Core has its databases open.
                linphoneService.shutdown()
            case .wakeKey:
                wakeKeyService.cleanup()
            case .notifications:
                notificationCenter.removeAllDeliveredNotifications()
                notificationCenter.removeAllPendingNotificationRequests()
            case .offlineQueue:
                offlineQueue.stopMonitoring()
                offlineQueue.clear()
            case .crashLogs:
                crashReportingService.clearCrashLogs()
            case .securityEvents:
                SecurityEventService.shared.clear()
            case .responseCache:
                clearResponseCache()
            case .cookies:
                HTTPCookieStorage.shared.cookies?.forEach { HTTPCookieStorage.shared.deleteCookie($0) }
            case .files:
                clearDirectory(FileManager.default.temporaryDirectory)
                for directory: FileManager.SearchPathDirectory in [
                    .cachesDirectory, .applicationSupportDirectory, .documentDirectory,
                ] {
                    if let url = FileManager.default.urls(for: directory, in: .userDomainMask).first {
                        clearDirectory(url)
                    }
                }
            case .preferences:
                if let bundleId = Bundle.main.bundleIdentifier {
                    UserDefaults.standard.removePersistentDomain(forName: bundleId)
                }
            case .cryptoSession:
                cryptoService.lock()
            }
        }
        return keychainCleared
    }

    // MARK: - Private

    /// Delete the cached responses, then leave behind a cache that cannot store another one.
    ///
    /// Replacing `URLCache.shared` with a fresh instance deletes nothing: an instance built
    /// with `diskPath: nil` inherits the *same* default on-disk store, so every cached
    /// response survives the swap and is served again the moment that store is consulted. It
    /// only looked like a clear because `storeCachedResponse(_:for:)` is asynchronous — on an
    /// idle device the write had not reached the store yet, so the next lookup missed for the
    /// wrong reason (#1658).
    ///
    /// So: delete through the instance that owns the store, then install a cache that is
    /// incapable of storing a write which was already in flight when the wipe ran. That
    /// ordering is what removes the race, rather than narrowing it.
    private func clearResponseCache() {
        URLCache.shared.removeAllCachedResponses()
        ResponseCachePolicy.installNonCachingSharedCache()
    }

    private func clearDirectory(_ url: URL) {
        let fm = FileManager.default
        guard let contents = try? fm.contentsOfDirectory(at: url, includingPropertiesForKeys: nil) else { return }
        for item in contents {
            try? fm.removeItem(at: item)
        }
    }
}

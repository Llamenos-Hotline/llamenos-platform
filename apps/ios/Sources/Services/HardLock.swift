import Foundation

/// What ``CryptoService/lock()`` does when the native session will not clear its device keys
/// (#4065). They may still be in this process's memory, so the app must not show itself as
/// locked. It ends the process instead, and the OS reclaims the memory the keys are in.
///
/// The notice that says why (``LockFailureNotice``) is recorded by ``CryptoService/lock()``
/// before it calls into the native session at all, so a trap inside that call leaves it too.
enum HardLock {
    /// Ends the process.
    static func endProcess() -> Never {
        exit(EXIT_FAILURE)
    }
}

/// Whether the app last closed while a lock was clearing the device keys. A marker file,
/// written synchronously because the process may end right after; it holds no key material
/// and nothing about the user. Recorded before the native clear and removed once it takes, so
/// it is also left when the OS ends the process mid-lock (a jetsam kill) after a clear that
/// may have taken: the notice says the app MAY not have locked. That is the fail-safe side;
/// a lock that failed is never left unreported.
struct LockFailureNotice {
    /// Where the marker lives.
    let marker: URL

    /// The app's notice, in Application Support.
    static let app = LockFailureNotice(
        marker: FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("lock-failure-notice", isDirectory: false)
    )

    func record() {
        let directory = marker.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        FileManager.default.createFile(atPath: marker.path, contents: Data())
    }

    /// Whether there is a failure to tell the user about. Reading it forgets nothing: the
    /// notice stays recorded until the user dismisses it (``clear()``), so a launch that ends
    /// before they have seen it shows it again on the next one.
    var isRecorded: Bool {
        FileManager.default.fileExists(atPath: marker.path)
    }

    /// The user has dismissed the notice, or the lock it was recorded for succeeded.
    func clear() {
        try? FileManager.default.removeItem(at: marker)
    }
}

/// A panic or remote wipe whose Keychain delete has not taken yet (#4065): it failed, or the
/// process ended part-way through it. Until it takes, no unlock is allowed, and every launch
/// and every unlock attempt retries the delete (``KeychainService/wipeIsOutstanding()``).
///
/// A marker file in Library, outside every directory a wipe clears, naming the identity it is
/// for (``KeychainService/identityFingerprint()``): a marker for another identity is left from
/// a wipe that did take, and it never acts on an identity created since. It holds no key
/// material and nothing about the user, only a SHA-256 of the already PIN-encrypted keys.
struct PendingWipe {
    /// Where the marker lives.
    let marker: URL

    /// The app's marker, in Library.
    static let app = PendingWipe(
        marker: FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("pending-wipe", isDirectory: false)
    )

    /// Records a wipe of `identity`, ahead of its delete. Answers whether it reached the disk.
    @discardableResult
    func record(identity: String) -> Bool {
        let directory = marker.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return (try? Data(identity.utf8).write(to: marker, options: .atomic)) != nil
    }

    /// The identity a wipe is still owed for, or nil.
    var recordedIdentity: String? {
        guard let data = FileManager.default.contents(atPath: marker.path) else { return nil }
        return String(decoding: data, as: UTF8.self)
    }

    /// The wipe took, or the marker names an identity that is gone.
    func clear() {
        try? FileManager.default.removeItem(at: marker)
    }
}

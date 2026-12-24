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

/// Whether the app last closed because a lock could not clear the device keys. A marker file,
/// written synchronously because the process may end right after; it holds no key material
/// and nothing about the user.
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

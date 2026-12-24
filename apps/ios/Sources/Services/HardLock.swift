import Foundation

/// What ``CryptoService/lock()`` does when the native session will not clear its device keys
/// (#4065). They may still be in this process's memory, so the app must not show itself as
/// locked. It ends the process instead, and the OS reclaims the memory the keys are in.
enum HardLock {
    /// Records why the app closed (``LockFailureNotice``), then ends the process. A notice
    /// shown before the process ends would go down with it; the next launch shows it.
    static func endProcess() -> Never {
        LockFailureNotice.app.record()
        exit(EXIT_FAILURE)
    }
}

/// Whether the app last closed because a lock could not clear the device keys. A marker file,
/// written synchronously because the process ends right after; it holds no key material and
/// nothing about the user.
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

    /// Whether to tell the user. Answers `true` once per recorded failure, then forgets it.
    func consume() -> Bool {
        guard FileManager.default.fileExists(atPath: marker.path) else { return false }
        try? FileManager.default.removeItem(at: marker)
        return true
    }
}

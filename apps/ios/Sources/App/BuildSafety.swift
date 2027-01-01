import Foundation

// MARK: - Build Safety: test settings never run in a release build
//
// Test hooks (keychain reset, injected identities, skipped hub validation) are compiled out
// of release builds by `#if UI_TESTING` / `#if DEBUG`. These are the two backstops: a
// release build that is launched with test settings stops, and a release build that was
// compiled with a test condition does not compile.

/// Namespace for production build integrity checks.
enum BuildSafety {

    /// The test settings present in a launch: the UI tests' launch arguments
    /// (`--test-*`, `--reset-keychain`) and `XCTEST_*` environment variables.
    static func testSettings(arguments: [String], environment: [String: String]) -> [String] {
        arguments.filter { $0 == "--reset-keychain" || $0.hasPrefix("--test-") }
            + environment.keys.filter { $0.hasPrefix("XCTEST_") }.sorted()
    }

    /// Call first thing at launch. In a release build, stops the app if it was launched with
    /// any test setting. Does nothing in a debug build, where the tests run.
    static func verifyProductionIntegrity() {
        #if !DEBUG
        let found = testSettings(
            arguments: ProcessInfo.processInfo.arguments,
            environment: ProcessInfo.processInfo.environment
        )
        // `fatalError`, not an assertion: assertions are compiled out of release builds.
        if !found.isEmpty {
            fatalError("[BuildSafety] test settings in a release build: \(found.joined(separator: ", "))")
        }
        #endif
    }
}

// MARK: - Compile-Time Safety Net
//
// RELEASE_HARDENED is set by the Release configuration (project.yml). A configuration that
// also defines a test condition would ship the test hooks in a hardened binary.

#if RELEASE_HARDENED && (DEBUG || UI_TESTING)
#error("RELEASE_HARDENED is defined together with DEBUG or UI_TESTING: this build would ship test code paths. Fix the build configuration.")
#endif

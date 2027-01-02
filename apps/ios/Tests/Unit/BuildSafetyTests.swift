import XCTest
@testable import Llamenos

final class BuildSafetyTests: XCTestCase {
    func testUITestArgumentsAndEnvironmentAreTestSettings() {
        let found = BuildSafety.testSettings(
            arguments: ["Llamenos", "--reset-keychain", "--test-admin", "--test-hub-url", "https://hub.example"],
            environment: ["XCTEST_ADMIN_SECRET": "x", "XCTEST_MOCK_PIN": "1", "HOME": "/"]
        )
        XCTAssertEqual(
            found,
            ["--reset-keychain", "--test-admin", "--test-hub-url", "XCTEST_ADMIN_SECRET", "XCTEST_MOCK_PIN"]
        )
    }

    /// What a person's launch carries, including Apple's own arguments and XCTest's variables.
    func testAnOrdinaryLaunchHasNone() {
        let found = BuildSafety.testSettings(
            arguments: ["Llamenos", "-AppleLanguages", "(fr)"],
            environment: ["XCTestConfigurationFilePath": "/tmp/x", "HOME": "/"]
        )
        XCTAssertEqual(found, [])
    }
}

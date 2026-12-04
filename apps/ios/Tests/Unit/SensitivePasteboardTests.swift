import Foundation
import UIKit
import UniformTypeIdentifiers
import XCTest
@testable import Llamenos

/// The pasteboard policy (#3169): every copy is local-only and expires, and nothing in
/// `Sources` reaches the pasteboard, or the system copy menu, by another route.
final class SensitivePasteboardTests: XCTestCase {

    private final class RecordingPasteboard: PasteboardWriting {
        var items: [[String: Any]] = []
        var options: [UIPasteboard.OptionsKey: Any] = [:]
        func setItems(_ items: [[String: Any]], options: [UIPasteboard.OptionsKey: Any]) {
            self.items = items
            self.options = options
        }
    }

    func testTheTextLandsOnThePasteboardIntact() {
        let pasteboard = RecordingPasteboard()
        let note = "Caller reports a checkpoint on 5th street (decrypted note body)"

        SensitivePasteboard.copy(note, to: pasteboard)

        XCTAssertEqual(pasteboard.items.count, 1)
        XCTAssertEqual(pasteboard.items.first?[UTType.utf8PlainText.identifier] as? String, note)
    }

    func testTheCopyIsLocalOnlySoThereIsNoUniversalClipboard() {
        let pasteboard = RecordingPasteboard()

        SensitivePasteboard.copy("secret", to: pasteboard)

        XCTAssertEqual(pasteboard.options[.localOnly] as? Bool, true)
    }

    func testTheCopyExpiresSixtySecondsAfterItWasMade() {
        let pasteboard = RecordingPasteboard()
        let now = Date(timeIntervalSince1970: 1_700_000_000)

        SensitivePasteboard.copy("secret", to: pasteboard, now: now)

        XCTAssertEqual(pasteboard.options[.expirationDate] as? Date, now.addingTimeInterval(60))
        XCTAssertEqual(SensitivePasteboard.expiry, 60)
    }

    func testTheAnnouncementStatesTheTimeout() {
        XCTAssertTrue(SensitivePasteboard.announcement().contains("60"))
        XCTAssertTrue(SensitivePasteboard.announcement(what: "Invite code copied").hasPrefix("Invite code copied"))
    }

    // MARK: - Boundary

    /// Every `.swift` file under `Sources`, with comments removed so prose naming an API
    /// is not a use of it.
    private func sources() throws -> [(path: String, code: String)] {
        let ios = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let root = ios.appendingPathComponent("Sources")
        let enumerator = try XCTUnwrap(FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil))
        var found: [(String, String)] = []
        for case let url as URL in enumerator where url.pathExtension == "swift" {
            var text = try String(contentsOf: url, encoding: .utf8)
            text = text.replacingOccurrences(of: "/\\*[\\s\\S]*?\\*/", with: "", options: .regularExpression)
            text = text.replacingOccurrences(of: "//.*", with: "", options: .regularExpression)
            found.append((url.path.replacingOccurrences(of: root.path + "/", with: ""), text))
        }
        return found
    }

    func testNoSourceWritesThePasteboardOutsideTheHelper() throws {
        let all = try sources()
        XCTAssertGreaterThan(all.count, 100, "the scan must see the real source tree")

        let offenders = all
            .filter { $0.path != "Services/SensitivePasteboard.swift" && $0.code.contains("UIPasteboard") }
            .map(\.path)

        XCTAssertEqual(offenders, [], "write the pasteboard only through SensitivePasteboard")
    }

    func testNoDecryptedTextOffersTheSystemCopyMenu() throws {
        // `.textSelection(.enabled)` is a system copy route that bypasses the helper.
        // The only text that may keep it is not decrypted data.
        let allowed: Set<String> = ["Views/Components/UpdateRequiredView.swift"]

        let offenders = try sources()
            .filter { $0.code.contains(".textSelection(.enabled)") && !allowed.contains($0.path) }
            .map(\.path)

        XCTAssertEqual(offenders, [], "selectable text must go through SensitivePasteboard instead")
    }
}

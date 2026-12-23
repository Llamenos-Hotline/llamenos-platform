import XCTest

/// XCUITest suite for hub switch end-to-end flow.
/// Verifies that switching the active hub updates the data scope and
/// that the active hub indicator correctly reflects the selection.
///
/// Maps to BDD scenario: hub-switch end-to-end.
final class HubSwitchUITests: BaseUITest {

    // MARK: - Helpers

    /// Navigate to the hub management screen via Settings > Hubs link.
    private func navigateToHubs() {
        navigateToSettings()
        scrollAndTap("settings-hubs-link")

        _ = anyElementExists([
            "hubs-list",
            "hubs-loading",
            "hubs-empty",
        ], timeout: 10)
    }

    /// Create a second hub via the UI form. Returns the slug used.
    /// Requires the hub management screen to already be visible.
    @discardableResult
    private func createSecondHubViaForm(slug: String) -> String {
        let createButton = find("hubs-create-btn")
        guard createButton.waitForExistence(timeout: 5) else {
            XCTFail("Create Hub button must be visible to create a second hub")
            return slug
        }
        createButton.tap()

        let nameField = find("hub-name-field")
        guard nameField.waitForExistence(timeout: 5) else {
            XCTFail("Hub name field must appear in the create hub form")
            return slug
        }
        typeText("Test Hub \(slug)", into: nameField)
        dismissKeyboard()

        // The slug is typed explicitly: the generated one stops after a character (#2035).
        let slugField = find("hub-slug-field")
        XCTAssertTrue(slugField.waitForExistence(timeout: 5), "The create hub form should have a slug field")
        let existing = (slugField.value as? String) ?? ""
        typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: existing.count) + "test-\(slug)", into: slugField)
        dismissKeyboard()

        let submitButton = find("hub-create-submit")
        guard submitButton.waitForExistence(timeout: 5) else {
            XCTFail("Hub create submit button must exist")
            return slug
        }
        submitButton.tap()

        // The sheet closes once the hub and its policies exist; its reader groups follow,
        // shown on the hub's row (#4000). The hub list is in the hierarchy behind an open
        // sheet, so its existence proves nothing.
        XCTAssertTrue(
            submitButton.waitForNonExistence(timeout: 30),
            "The create hub sheet must close once the hub is founded"
        )
        XCTAssertTrue(find("hubs-list").waitForExistence(timeout: 10), "The hub list must show after the sheet closes")
        return slug
    }

    // MARK: - Scenario: Hub switch updates data scope

    /// End-to-end test: create two hubs, switch between them, verify
    /// the active hub indicator updates and the notes screen loads.
    func testHubSwitchUpdatesDataScope() throws {
        given("the app is launched as admin with live API") {
            launchAsAdminWithAPI()
        }

        when("I navigate to hub management") {
            navigateToHubs()
        }

        then("the hub list is visible") {
            let hubList = find("hubs-list")
            XCTAssertTrue(
                hubList.waitForExistence(timeout: 10),
                "Hub list must be visible after navigating to Settings > Hubs"
            )
        }

        // The form sets the slug to test-<n>; if it only auto-fills from the name it is
        // test-hub-<n>. Either way the row is the one this test created: a super-admin
        // lists every hub on the server, including other test classes' hubs, so "the
        // second row" is whichever hub happens to sort there — in runs 36352561511,
        // 36359693222 and 36364790578 it was AdminSidebarUITests' hub.
        var createdRow = NSPredicate(value: false)
        when("I create a second hub via the creation form") {
            let uniqueSlug = "\(Int(Date().timeIntervalSince1970) % 100000)"
            createSecondHubViaForm(slug: uniqueSlug)
            createdRow = NSPredicate(
                format: "identifier BEGINSWITH 'hub-row-test-' AND identifier ENDSWITH %@", "-\(uniqueSlug)"
            )
        }

        then("at least two hub rows are visible") {
            let hubRows = app.descendants(matching: .any)
                .matching(NSPredicate(format: "identifier BEGINSWITH 'hub-row-'"))
            let firstRow = hubRows.firstMatch
            XCTAssertTrue(
                firstRow.waitForExistence(timeout: 10),
                "Hub rows must appear in the list after creating a second hub"
            )
            XCTAssertGreaterThanOrEqual(
                hubRows.count, 2,
                "At least two hub rows must be visible after hub creation"
            )
        }

        when("I tap the new hub's row to switch") {
            // A super-admin lists every hub on the server, this shard's other
            // test classes' included, so the hub just created sorts last and is
            // usually below the fold.
            let row = scrollToMatch(createdRow)
            XCTAssertTrue(row.exists, "The hub this test created must be listed")
            row.tap()
        }

        then("the active hub indicator moves to that row") {
            // The row is looked up again, scrolled to: the switch can move it off screen.
            // This launch's device joined the class hub after the test admin made its
            // reader groups, so nothing has granted it an epoch there and the "waiting for
            // an admin" banner sits above the tabs until the switch (#4000). The hub this
            // test founded is one whose groups this device made, so the banner goes, the
            // screen re-lays out under it, and the list comes back at its top, with the new
            // hub's row — the last — below the fold.
            let row = scrollToMatch(createdRow)
            let selected = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isSelected == true"), object: row)
            let switched = XCTWaiter().wait(for: [selected], timeout: 10) == .completed
            let alert = app.alerts.firstMatch
            let shown = alert.exists
                ? " The app showed \"\(alert.label)\": "
                    + alert.staticTexts.allElementsBoundByIndex.map(\.label).joined(separator: " ")
                : ""
            XCTAssertTrue(switched, "The tapped hub must become the active hub.\(shown)")
        }

        and("the notes screen loads without an error state after the hub switch") {
            navigateToNotes()

            // Either the notes list or empty state must appear — no error screen
            let loaded = anyElementExists([
                "notes-list",
                "notes-empty-state",
            ], timeout: 10)
            XCTAssertTrue(
                loaded,
                "Notes screen must load (list or empty state) after switching hub — no error state"
            )
        }
    }
}

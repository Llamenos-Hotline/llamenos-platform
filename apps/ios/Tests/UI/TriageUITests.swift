import XCTest

/// XCUITest suite for Triage Queue views.
/// Tests triage list, filters, detail view, and convert-to-case flow.
///
/// Every test runs as admin on a hub of its own with the jail-support template applied, so
/// the queue's state is known — it holds exactly the reports the test put there — instead
/// of being whatever the shared class hub happens to contain.
///
/// Maps to BDD scenarios: triage-list, triage-filters, triage-convert.
final class TriageUITests: BaseUITest {

    // MARK: - Helpers

    @discardableResult
    private func launchOnTriageHub() -> String? {
        guard let hubId = TestAdminAPI.createHub(
            name: "ios-triage-\(UUID().uuidString.prefix(8))", baseURL: testHubURL
        ) else { return nil }
        TestAdminAPI.setCaseManagement(enabled: true, hubId: hubId, baseURL: testHubURL)
        TestAdminAPI.applyTemplate("jail-support", hubId: hubId, baseURL: testHubURL)
        launchAsAdminWithAPI(hubId: hubId)
        return hubId
    }

    /// Navigate to the triage screen via the dashboard quick action card and wait for it to
    /// settle on a list or an empty state.
    private func navigateToTriage() {
        scrollAndTap("dashboard-triage-action")
        let settled = app.descendants(matching: .any).matching(
            NSPredicate(format: "identifier IN %@", ["triage-list", "triage-empty-state", "triage-error"])
        ).firstMatch
        XCTAssertTrue(settled.waitForExistence(timeout: 20), "The triage queue should settle on a state")
        XCTAssertFalse(find("triage-loading").exists, "The triage queue should have finished loading")
    }

    /// Launch on a triage hub holding one arrest report, submitted through the typed form
    /// like any reporter's, then start again on the dashboard as another admin's new device.
    ///
    /// The second launch holds no epoch of the hub's reader groups (the first one founded
    /// them), so the "waiting for an admin" notice lands above the tabs once the keyring has
    /// loaded the hub, and moves every dashboard card down. That can be seconds after the
    /// dashboard is up: wait for it here, or a tap aimed at the triage card opens Contacts.
    private func launchOnTriageHubWithReport(titled title: String = "Arrests at the march") {
        guard let hubId = launchOnTriageHub() else { return }
        scrollAndTap("dashboard-reports-action")
        tapWhenSettled(find("create-report-button"), timeout: Self.eventBackstop)
        tapWhenSettled(find("report-type-lo_arrest_report"), timeout: Self.eventBackstop)
        XCTAssertTrue(find("typed-report-submit").waitForExistence(timeout: Self.eventBackstop))
        typeText(title, into: find("typed-report-title-input"))
        for (field, value) in [
            ("field-location", "5th and Main"),
            ("field-time", "9:40 pm"),
            ("field-arrestee_details", "Two people"),
        ] {
            let container = scrollToVisible(field)
            let textField = container.textFields.firstMatch
            let textView = container.textViews.firstMatch
            typeText(value, into: textField.exists ? textField : (textView.exists ? textView : container))
        }
        app.buttons["typed-report-submit"].tap()
        XCTAssertTrue(
            find("typed-report-submit").waitForNonExistence(timeout: Self.eventBackstop),
            "The report should be saved"
        )
        app.terminate()
        launchAsAdminWithAPI(hubId: hubId)
        XCTAssertTrue(
            find("group-keys-alert-waiting-for-admin").waitForExistence(timeout: Self.eventBackstop),
            "A new device with no key grant should be told it is waiting for an admin"
        )
    }

    private func firstTriageRow() -> XCUIElement {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'triage-row-'"))
            .firstMatch
    }

    // MARK: - Scenario: Triage list shows reports or empty state

    /// A report that allows case conversion is in the queue as a row.
    func testTriageListShowsReports() {
        given("a hub with one arrest report awaiting triage") {
            launchOnTriageHubWithReport()
        }
        when("I open the triage queue") {
            navigateToTriage()
        }
        then("the queue lists that report") {
            XCTAssertTrue(find("triage-list").exists, "A queue with a report should show the list")
            XCTAssertTrue(firstTriageRow().exists, "The report should be a row")
            XCTAssertFalse(find("triage-empty-state").exists)
        }
    }

    // MARK: - Scenario: Triage list shows report cards

    /// Exactly one row per eligible report.
    func testTriageListShowsReportCards() {
        given("a hub with one arrest report awaiting triage") {
            launchOnTriageHubWithReport()
        }
        when("I open the triage queue") {
            navigateToTriage()
        }
        then("there is exactly one row") {
            let rows = app.descendants(matching: .any)
                .matching(NSPredicate(format: "identifier BEGINSWITH 'triage-row-'"))
            XCTAssertEqual(rows.count, 1, "One report was submitted")
        }
    }

    // MARK: - Scenario: Triage filter

    /// The filter menu offers every status and choosing one narrows the queue to that status.
    func testTriageFilterButtonVisible() {
        given("an admin on a hub with an empty triage queue") {
            launchOnTriageHub()
            navigateToTriage()
        }
        when("I open the filter menu") {
            // Tap the toolbar item, not the Button inside it, like every other toolbar tap in
            // this suite. On a hosted runner (iOS 18.5 SDK build on the iOS 26.2 simulator) the
            // inner Button reports hit point {-1, -1} and XCTest fails to "scroll it to
            // visible" — 6 of 6 hosted runs, while the toolbar item taps fine (#2355). The
            // menu opening is proved below by its statuses, not by this tap.
            let filter = find("triage-filter-button")
            XCTAssertTrue(filter.waitForExistence(timeout: 5), "The queue should offer a status filter")
            filter.tap()
        }
        then("it offers every status") {
            for status in ["All", "Pending", "In Progress", "Completed"] {
                XCTAssertTrue(
                    app.buttons[status].waitForExistence(timeout: 5),
                    "The filter should offer '\(status)'"
                )
            }
            for status in ["Reviewing", "Converted", "Dismissed"] {
                XCTAssertFalse(app.buttons[status].exists, "The server has no '\(status)' status to filter by")
            }
        }
        when("I choose In Progress") {
            app.buttons["In Progress"].tap()
        }
        then("the empty queue says there are no in progress reports") {
            let empty = find("triage-empty-state")
            XCTAssertTrue(empty.waitForExistence(timeout: 10), "An empty queue should stay on its empty state")
            XCTAssertTrue(
                app.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] 'in progress'")).firstMatch
                    .waitForExistence(timeout: 5),
                "The empty state should name the filter that produced it"
            )
        }
    }

    // MARK: - Scenario: Triage detail shows report info

    /// Opening a queued report shows its title, status and metadata.
    func testTriageDetailShowsInfo() {
        given("a hub with one arrest report awaiting triage") {
            launchOnTriageHubWithReport()
            navigateToTriage()
        }
        when("I tap the report") {
            let row = firstTriageRow()
            XCTAssertTrue(row.waitForExistence(timeout: 10), "The queue should list the report")
            row.tap()
        }
        then("the detail shows its title, status and metadata") {
            XCTAssertTrue(find("triage-detail-view").waitForExistence(timeout: 5))
            XCTAssertTrue(find("triage-report-title").exists, "Triage detail should show the report title")
            XCTAssertTrue(find("triage-report-status").exists, "Triage detail should show the report status")
            XCTAssertTrue(find("triage-metadata").exists, "Triage detail should show the metadata section")
        }
    }

    // MARK: - Scenario: Convert to case

    /// A report whose type allows case conversion offers Convert to Case.
    func testConvertToCaseButtonVisible() {
        given("an arrest report (case conversion allowed) is open in triage") {
            launchOnTriageHubWithReport()
            navigateToTriage()
            let row = firstTriageRow()
            XCTAssertTrue(row.waitForExistence(timeout: 10))
            row.tap()
            XCTAssertTrue(find("triage-detail-view").waitForExistence(timeout: 5))
        }
        then("Convert to Case is offered and enabled") {
            let convert = scrollToFind("triage-convert-button", maxSwipes: 3)
            XCTAssertTrue(convert.exists, "lo_arrest_report allows case conversion")
            XCTAssertTrue(convert.isEnabled)
        }
    }

    // MARK: - Scenario: Convert a report and open the case

    /// Converting asks for one of the hub's case types, and the new case opens with the
    /// report's title — which only this device and the hub's readers can decrypt.
    func testConvertingAReportCreatesACaseThatOpens() {
        let title = "Arrests \(UUID().uuidString.prefix(6))"
        given("an arrest report is open in triage") {
            launchOnTriageHubWithReport(titled: title)
            navigateToTriage()
            tapWhenSettled(firstTriageRow(), timeout: Self.eventBackstop)
        }
        when("I convert it to an arrest case") {
            _ = scrollToFind("triage-convert-button", maxSwipes: 3)
            tapWhenSettled(find("triage-convert-button"), timeout: Self.eventBackstop)
            tapWhenSettled(find("triage-convert-type-arrest_case"), timeout: Self.eventBackstop)
            tapWhenSettled(find("triage-convert-confirm"), timeout: Self.eventBackstop)
            XCTAssertTrue(
                find("triage-convert-confirm").waitForNonExistence(timeout: Self.eventBackstop),
                "The sheet should close once the case is made"
            )
            XCTAssertFalse(find("triage-convert-error").exists)
        }
        then("the new case is listed and opens under the report's title") {
            navigateToCases()
            let row = app.descendants(matching: .any)
                .matching(NSPredicate(format: "identifier BEGINSWITH 'case-list-row-'"))
                .firstMatch
            tapWhenSettled(row, timeout: Self.eventBackstop)
            let caseTitle = find("case-detail-title")
            XCTAssertTrue(caseTitle.waitForExistence(timeout: Self.eventBackstop), "The case should open")
            XCTAssertEqual(caseTitle.label, title)
        }
    }

    // MARK: - Scenario: Triage report type label

    /// A typed report names its type in the detail.
    func testTriageReportTypeLabelVisible() {
        given("an arrest report is open in triage") {
            launchOnTriageHubWithReport()
            navigateToTriage()
            let row = firstTriageRow()
            XCTAssertTrue(row.waitForExistence(timeout: 10))
            row.tap()
            XCTAssertTrue(find("triage-detail-view").waitForExistence(timeout: 5))
        }
        then("the detail names the report's type") {
            let typeLabel = find("triage-report-type")
            XCTAssertTrue(typeLabel.waitForExistence(timeout: 3), "A typed report shows its type")
            XCTAssertTrue(typeLabel.label.contains("LO Arrest Report"), "It should be the arrest report type")
        }
    }

    // MARK: - Scenario: Dashboard has triage quick action

    /// The dashboard's triage card opens the triage queue.
    func testDashboardHasTriageQuickAction() {
        given("I am authenticated as admin") {
            launchOnTriageHub()
        }
        when("I tap the triage card on the dashboard") {
            scrollAndTap("dashboard-triage-action")
        }
        then("the triage queue opens") {
            XCTAssertTrue(
                find("triage-empty-state").waitForExistence(timeout: 20),
                "Tapping the triage card should open the queue, which is empty on this hub"
            )
            XCTAssertFalse(find("dashboard-title").isHittable, "The dashboard should be covered by the queue")
        }
    }

    // MARK: - Scenario: Triage empty state

    /// A hub with no reports has an empty queue: the empty state, with no list, spinner or error.
    func testTriageEmptyState() {
        given("an admin on a hub with no reports") {
            launchOnTriageHub()
        }
        when("I navigate to triage") {
            navigateToTriage()
        }
        then("the queue is empty") {
            XCTAssertTrue(find("triage-empty-state").exists, "A hub with no reports has nothing to triage")
            XCTAssertFalse(find("triage-list").exists)
            XCTAssertFalse(find("triage-error").exists, "An empty queue is not an error")
            XCTAssertFalse(firstTriageRow().exists)
        }
    }
}

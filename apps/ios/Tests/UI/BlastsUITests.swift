import XCTest

/// BDD tests for the Message Blasts feature (Epic 245).
/// Tests the blasts list, creation flow, scheduling, and admin-only visibility.
final class BlastsUITests: BaseUITest {

    // MARK: - Helper: Navigate to Blasts

    /// Navigate to the blasts screen via the Dashboard quick action card (admin only).
    private func navigateToBlasts() {
        let blastsAction = find("dashboard-blasts-action")
        XCTAssertTrue(
            blastsAction.waitForExistence(timeout: 10),
            "Dashboard blasts quick action should exist for admin"
        )
        blastsAction.tap()
        XCTAssertTrue(
            app.navigationBars["Message Blasts"].waitForExistence(timeout: 10),
            "Tapping the blasts card should open Message Blasts"
        )
    }

    /// Launch as admin on a hub of its own, so the blasts screen starts empty and no other
    /// test's blasts are in it.
    private func launchOnFreshHub() -> String {
        launchAsAdminOnFreshHub(named: "ios-blasts") ?? ""
    }

    /// Open the create sheet from the toolbar button, which is there whether or not any blast
    /// exists.
    private func openCreateSheet() {
        scrollAndTap("dashboard-blasts-action")
        let create = find("create-blast-button")
        XCTAssertTrue(create.waitForExistence(timeout: 15), "The toolbar should offer to create a blast")
        create.tap()
        XCTAssertTrue(find("blast-name-input").waitForExistence(timeout: 5), "The create sheet should open")
    }

    /// The hub's blasts as the server holds them.
    private func serverBlasts(hubId: String, file: StaticString = #filePath, line: UInt = #line) -> [[String: Any]] {
        guard let data = TestAdminAPI.send("GET", "/api/hubs/\(hubId)/blasts", baseURL: testHubURL, file: file, line: line),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let blasts = object["blasts"] as? [[String: Any]]
        else {
            XCTFail("The server should answer with the hub's blasts", file: file, line: line)
            return []
        }
        return blasts
    }

    /// Open the create sheet and give the blast a name and a message.
    private func composeBlast(named name: String) {
        openCreateSheet()
        typeText(name, into: find("blast-name-input"))
        typeText("Rally moved to 6pm", into: find("blast-message-input"))
    }

    /// Tap Send Now, or Confirm Schedule, and wait for the question it has to ask first.
    private func askToSend(with button: String = "blast-send-button") -> XCUIElement {
        tapWhenSettled(scrollToVisible(button))
        let confirmation = app.alerts.firstMatch
        XCTAssertTrue(confirmation.waitForExistence(timeout: Self.eventBackstop), "\(button) should ask first")
        return confirmation
    }

    // MARK: - Scenario: Send Now sends after a confirmation

    func testSendNowConfirmsTheAudienceThenSends() {
        var hubId = ""
        let name = "Send \(UUID().uuidString.prefix(8))"
        var confirmation: XCUIElement!
        given("I have composed a blast on a hub with no subscribers") {
            hubId = launchOnFreshHub()
            composeBlast(named: name)
        }
        when("I tap Send Now") {
            confirmation = askToSend()
        }
        then("I am told how many it reaches before anything is stored") {
            let audience = String(format: appString("blast_recipient_count"), "0")
            XCTAssertTrue(
                confirmation.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", audience)).firstMatch.exists,
                "The confirmation should name the audience size"
            )
            XCTAssertEqual(serverBlasts(hubId: hubId).count, 0, "Nothing is stored before the admin confirms")
        }
        and("confirming sends it, and the list shows it sending") {
            confirmation.buttons[appString("blast_send_now")].tap()
            XCTAssertTrue(find("blast-name-input").waitForNonExistence(timeout: Self.eventBackstop), "The sheet should close")

            let blasts = serverBlasts(hubId: hubId)
            XCTAssertEqual(blasts.compactMap { $0["name"] as? String }, [name])
            let status = blasts.first?["status"] as? String
            // With nobody to deliver to, the delivery worker may already have finished it.
            XCTAssertTrue(status == "sending" || status == "sent", "The blast should have been sent, not saved: \(status ?? "nil")")
            let badge = find("blast-status-\(blasts.first?["id"] as? String ?? "")")
            XCTAssertTrue(badge.waitForExistence(timeout: Self.eventBackstop))
            XCTAssertTrue(badge.label.contains(appString("blast_status_sending")), "Shown as: \(badge.label)")
        }
    }

    // MARK: - Scenario: Scheduling is part of the create call

    func testScheduledBlastIsListedAsScheduled() {
        var hubId = ""
        given("I have composed a blast") {
            hubId = launchOnFreshHub()
            composeBlast(named: "Later \(UUID().uuidString.prefix(8))")
        }
        when("I schedule it for the offered time and confirm") {
            tapWhenSettled(scrollToVisible("blast-schedule-button"))
            let confirmation = askToSend(with: "blast-confirm-schedule")
            XCTAssertEqual(serverBlasts(hubId: hubId).count, 0, "Nothing is scheduled before the admin confirms")
            confirmation.buttons[appString("blast_confirm_schedule")].tap()
        }
        then("the sheet closes and the blast is scheduled, not sent") {
            XCTAssertTrue(find("blast-name-input").waitForNonExistence(timeout: Self.eventBackstop), "The sheet should close")
            let blast = serverBlasts(hubId: hubId).first
            XCTAssertEqual(blast?["status"] as? String, "scheduled")
            XCTAssertNotNil(blast?["scheduledAt"] as? String)
            XCTAssertTrue(find("blast-scheduled-at-\(blast?["id"] as? String ?? "")").waitForExistence(timeout: Self.eventBackstop))
        }
    }

    // MARK: - Scenario: A refused send is shown

    func testRefusedSendIsShownAndKeepsTheDraft() {
        var hubId = ""
        let name = "Refused \(UUID().uuidString.prefix(8))"
        given("a hub that has already sent all the blasts it may today") {
            hubId = launchOnFreshHub()
            TestAdminAPI.send("PATCH", "/api/hubs/\(hubId)/blasts/settings", ["maxBlastsPerDay": 1], baseURL: testHubURL)
            let first = TestAdminAPI.send(
                "POST", "/api/hubs/\(hubId)/blasts",
                ["name": "First", "content": ["body": "Hello"], "channels": ["sms"]], baseURL: testHubURL
            )
            let envelope = first.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            let id = (envelope?["blast"] as? [String: Any])?["id"] as? String ?? ""
            TestAdminAPI.send("POST", "/api/hubs/\(hubId)/blasts/\(id)/send", baseURL: testHubURL)
        }
        when("I send another and confirm") {
            composeBlast(named: name)
            askToSend().buttons[appString("blast_send_now")].tap()
        }
        then("I am told it was saved and not sent") {
            let failure = find("blast-action-error")
            XCTAssertTrue(failure.waitForExistence(timeout: Self.eventBackstop), "A refused send must be shown")
            XCTAssertTrue(
                failure.label.contains(appString("blast_error_daily_limit")),
                "The refusal should say why: \(failure.label)"
            )
            let draft = serverBlasts(hubId: hubId).first { $0["name"] as? String == name }
            XCTAssertEqual(draft?["status"] as? String, "draft")
        }
    }

    // MARK: - Scenario: Blasts quick action visible for admin

    func testBlastsQuickActionVisibleForAdmin() {
        given("I am authenticated as admin") {
            launchAsAdminWithAPI()
        }
        then("the dashboard should show a blasts quick action") {
            // Scroll down to find blasts action (it's below reports and contacts)
            let blastsAction = scrollToFind("dashboard-blasts-action")
            XCTAssertTrue(
                blastsAction.exists,
                "Dashboard should have a blasts quick action card for admin"
            )
        }
    }

    // MARK: - Scenario: Blasts quick action hidden for volunteer

    func testBlastsQuickActionHiddenForVolunteer() {
        given("I am authenticated as a volunteer") {
            launchAuthenticated()
        }
        then("the dashboard is up and does not show a blasts quick action") {
            XCTAssertTrue(find("dashboard-title").waitForExistence(timeout: 15), "The dashboard should have loaded")
            XCTAssertTrue(
                find("dashboard-reports-action").waitForExistence(timeout: 10) || scrollToFind("dashboard-reports-action").exists,
                "The quick actions section should have rendered"
            )
            let blastsAction = scrollToFind("dashboard-blasts-action", maxSwipes: 3)
            XCTAssertFalse(
                blastsAction.exists,
                "Dashboard should not have blasts quick action for volunteer"
            )
        }
    }

    // MARK: - Scenario: Blasts list shows content or empty state

    /// A hub with no blasts shows the empty state — not a list, a spinner or an error.
    func testBlastsListShowsContent() {
        given("I am authenticated as admin on a hub with no blasts") {
            _ = launchOnFreshHub()
        }
        when("I navigate to blasts") {
            scrollAndTap("dashboard-blasts-action")
        }
        then("I should see the empty state") {
            XCTAssertTrue(
                find("blasts-empty-state").waitForExistence(timeout: 20),
                "A hub with no blasts should show the empty state"
            )
            XCTAssertFalse(find("blasts-list").exists)
            XCTAssertFalse(find("blasts-error").exists)
            XCTAssertFalse(find("blasts-loading").exists)
        }
    }

    // MARK: - Scenario: Create blast button opens the sheet

    func testCreateBlastButtonExists() {
        given("I am authenticated as admin on a hub with no blasts") {
            _ = launchOnFreshHub()
        }
        when("I tap the create button in the toolbar") {
            openCreateSheet()
        }
        then("a blast cannot be sent without a name and a message") {
            XCTAssertFalse(
                find("blast-send-button").isEnabled,
                "Send Now must stay off until the blast has a name, a message and a channel"
            )
        }
    }

    // MARK: - Scenario: Create blast sheet opens with all elements

    func testCreateBlastSheetOpens() {
        given("I am authenticated as admin on a hub with no blasts") {
            _ = launchOnFreshHub()
        }
        when("I open the create sheet") {
            openCreateSheet()
        }
        then("each channel is a toggle and Send Now needs content") {
            for (channel, identifier) in [
                ("sms", "blast-channel-sms"), ("whatsapp", "blast-channel-whatsapp"), ("signal", "blast-channel-signal"),
            ] {
                let toggle = find(identifier)
                XCTAssertTrue(toggle.exists, "\(channel) channel toggle should exist")
                XCTAssertNotNil(toggle.value as? String, "\(channel) should be a toggle with an on/off value")
            }
            XCTAssertEqual(find("blast-channel-sms").value as? String, "1", "SMS is the default channel")
            XCTAssertEqual(find("blast-channel-whatsapp").value as? String, "0")
            XCTAssertEqual(find("blast-channel-signal").value as? String, "0")
            XCTAssertFalse(find("blast-send-button").isEnabled, "Send Now should be off while the form is empty")

            let name = find("blast-name-input")
            typeText("Evening update", into: name)
            XCTAssertFalse(find("blast-send-button").isEnabled, "A name alone is not a blast")
            let message = find("blast-message-input")
            typeText("Rally moved to 6pm", into: message)
            XCTAssertTrue(find("blast-send-button").isEnabled, "A name, a message and a channel make a sendable blast")

            find("blast-channel-sms").switches.firstMatch.tap()
            XCTAssertFalse(find("blast-send-button").isEnabled, "A blast with no channel cannot be sent")
        }
    }

    // MARK: - Scenario: Schedule button toggles date picker

    func testScheduleButtonTogglesDatePicker() {
        given("I am authenticated as admin with the create sheet open") {
            _ = launchOnFreshHub()
            openCreateSheet()
            XCTAssertFalse(find("blast-schedule-picker").exists, "The schedule picker is hidden until asked for")
        }
        when("I tap Schedule for Later") {
            find("blast-schedule-button").tap()
        }
        then("the date picker and Confirm Schedule appear, and tapping again hides them") {
            XCTAssertTrue(find("blast-schedule-picker").waitForExistence(timeout: 5), "The schedule date picker should appear")
            // The picker's section pushes the Actions section down, and a SwiftUI `Form` only
            // instantiates rows near the viewport: Confirm Schedule is in the data, not yet in
            // the hierarchy, until the form is scrolled to it (merge group 49964299988).
            let confirm = scrollToVisible("blast-confirm-schedule")
            XCTAssertTrue(confirm.exists && confirm.isHittable, "Confirm schedule button should appear")

            let hide = scrollToVisible("blast-schedule-button")
            XCTAssertTrue(hide.isHittable, "Hide Schedule should be reachable")
            tapWhenSettled(hide)
            XCTAssertTrue(
                find("blast-schedule-picker").waitForNonExistence(timeout: 5),
                "Hide Schedule should remove the date picker"
            )
            XCTAssertTrue(
                find("blast-confirm-schedule").waitForNonExistence(timeout: 5),
                "Hide Schedule should remove Confirm Schedule"
            )
        }
    }

    // MARK: - Scenario: Cancel blast creation

    func testCancelBlastCreation() {
        var hubId = ""
        let name = "Cancelled \(UUID().uuidString.prefix(8))"
        given("I am authenticated as admin with the create sheet open and a name typed") {
            hubId = launchOnFreshHub()
            openCreateSheet()
            let input = find("blast-name-input")
            typeText(name, into: input)
        }
        when("I cancel") {
            app.buttons["cancel-blast-create"].tap()
        }
        then("the sheet is gone and no blast was created") {
            XCTAssertTrue(find("blast-name-input").waitForNonExistence(timeout: 10), "Cancel should close the sheet")
            let data = TestAdminAPI.send("GET", "/api/hubs/\(hubId)/blasts", baseURL: testHubURL)
            let text = data.map { String(decoding: $0, as: UTF8.self) } ?? ""
            XCTAssertFalse(text.contains(name), "A cancelled blast must not reach the server: \(text)")
        }
    }

    // MARK: - Scenario: Empty state shows create button

    /// A hub with no blasts offers to create the first one, and the button opens the sheet.
    func testEmptyStateShowsCreateButton() {
        given("I am authenticated as admin on a hub with no blasts") {
            _ = launchOnFreshHub()
        }
        when("I open blasts and tap the empty state's button") {
            scrollAndTap("dashboard-blasts-action")
            let createFirst = find("create-first-blast")
            XCTAssertTrue(createFirst.waitForExistence(timeout: 20), "The empty state should offer to create the first blast")
            createFirst.tap()
        }
        then("the create sheet opens") {
            XCTAssertTrue(find("blast-name-input").waitForExistence(timeout: 5), "Create First Blast should open the sheet")
        }
    }
}

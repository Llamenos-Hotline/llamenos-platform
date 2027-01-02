import XCTest

/// #4301: every `llamenos://` link and notification type opens its tab and item, from the
/// unlocked app and after unlock when it was locked.
///
/// Links go through `TestLinkField`, and notification taps through its
/// `llamenos://test-notification-tap` URL, which hands the tap handler the `userInfo` the
/// notification service extension would have written.
final class DeepLinkUITests: BaseUITest {

    // MARK: - Helpers

    override func setUp() {
        super.setUp()
        app.launchArguments.append("--test-link-field")
    }

    private func follow(_ link: String) {
        typeText(link, into: find("test-link-field"))
        tapWhenSettled(find("test-link-open"))
    }

    private func tapNotification(_ type: String, entity: String? = nil) {
        var link = "llamenos://test-notification-tap?deepLinkType=\(type)"
        if let entity { link += "&deepLinkEntityId=\(entity)" }
        follow(link)
    }

    private func assertShows(
        _ identifiers: [String], _ message: String, file: StaticString = #filePath, line: UInt = #line
    ) {
        XCTAssertTrue(anyElementExists(identifiers), message, file: file, line: line)
    }

    /// The linked screen is up and shows one of `identifiers`; then it is closed again.
    private func assertLinkedScreen(
        _ identifiers: [String], _ message: String, file: StaticString = #filePath, line: UInt = #line
    ) {
        assertShows(identifiers, message, file: file, line: line)
        tapWhenSettled(find("linked-screen-close"), file: file, line: line)
        assertGone("linked-screen", file: file, line: line)
    }

    private func assertGone(_ identifier: String, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(
            find(identifier).waitForNonExistence(timeout: Self.eventBackstop),
            "'\(identifier)' should leave the screen", file: file, line: line
        )
    }

    /// The id of the only row whose identifier starts with `prefix`.
    private func rowId(_ prefix: String, file: StaticString = #filePath, line: UInt = #line) -> String {
        let row = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH %@", prefix))
            .firstMatch
        XCTAssertTrue(
            row.waitForExistence(timeout: Self.eventBackstop), "A '\(prefix)' row should be listed",
            file: file, line: line
        )
        return String(row.identifier.dropFirst(prefix.count))
    }

    // MARK: - Tabs and screens

    func testLinksAndTapsOpenTheirTabsAndScreens() {
        launchAsAdminWithAPI()

        when("a link and a tap lead to each tab") {
            follow("llamenos://notes")
            assertShows(["create-note-button"], "The notes link should select Notes")
            tapNotification("shift_reminder")
            assertShows(["clock-in-button", "clock-out-button"], "A shift reminder should select Shifts")
            follow("llamenos://conversations")
            assertShows(
                ["conversations-list", "conversations-empty-state", "conversations-filter-button"],
                "The conversations link should select Messages"
            )
            follow("llamenos://cases")
            assertShows(
                ["case-list", "case-empty-state", "cms-not-enabled", "case-load-error"],
                "The cases link should select Cases"
            )
            follow("llamenos://settings")
            assertShows(["settings-account-link"], "The settings link should select Settings")
            tapNotification("incoming_call")
            assertShows(["dashboard-title"], "A ringing call's tap should select the dashboard")
        }
        then("the screens no tab shows open over their tab") {
            follow("llamenos://reports")
            assertLinkedScreen(["reports-empty-state", "reports-list"], "The reports link should open Reports")
            follow("llamenos://calls")
            assertLinkedScreen(
                ["call-history-empty", "call-history-list"], "The calls link should open the call history"
            )
            follow("llamenos://admin")
            assertLinkedScreen(["admin-tab-view"], "The admin link should open the admin panel")
        }
    }

    // MARK: - Items

    // One test per kind of item (#4378): each creates only what its links open.

    /// A hub of the test's own, so that the row it creates is the only one of its kind.
    private func linksHub() -> String? {
        TestAdminAPI.createHub(name: "ios-links-\(UUID().uuidString.prefix(8))", baseURL: testHubURL)
    }

    /// Leave for another tab, so that what follows has to select the item's tab itself.
    private func startFromAnotherTab() {
        follow("llamenos://settings")
        assertShows(["settings-account-link"], "Start from another tab")
    }

    func testNoteLinkOpensTheNote() {
        guard let hubId = linksHub() else { return }
        launchAsAdminWithAPI(hubId: hubId)
        let callId = simulateIncomingCall(callerNumber: "+15551230001", hubId: hubId).callId
        XCTAssertFalse(callId.isEmpty, "The call should be created")

        let noteText = "Linked note \(UUID().uuidString.prefix(8))"
        var noteId = ""
        given("a note in the hub") {
            follow("llamenos://notes")
            tapWhenSettled(find("create-note-button"))
            typeText(noteText, into: find("note-text-editor"))
            chooseNoteCall(callId)
            tapWhenSettled(find("save-note"))
            assertGone("note-text-editor")
            noteId = rowId("note-row-")
        }
        startFromAnotherTab()

        follow("llamenos://notes/\(noteId)")

        XCTAssertTrue(find("note-detail-text").waitForExistence(timeout: Self.eventBackstop))
        XCTAssertEqual(find("note-detail-text").label, noteText)
        assertLinkedScreen(["note-detail-view"], "The note link should open the note")
    }

    func testReportLinkOpensTheReport() {
        guard let hubId = linksHub() else { return }
        launchAsAdminWithAPI(hubId: hubId)

        let reportTitle = "Linked report \(UUID().uuidString.prefix(8))"
        var reportId = ""
        given("a report in the hub") {
            scrollAndTap("dashboard-reports-action")
            tapWhenSettled(find("create-report-button"))
            typeText(reportTitle, into: find("report-title-input"))
            let body = scrollToVisible("report-body-input")
            let input = body.textViews.firstMatch.exists ? body.textViews.firstMatch : body
            typeText("The gate on the north side is broken.", into: input)
            tapWhenSettled(find("report-submit-button"))
            assertGone("report-body-input")
            reportId = rowId("report-row-")
        }
        startFromAnotherTab()

        follow("llamenos://reports/\(reportId)")

        XCTAssertTrue(find("report-title").waitForExistence(timeout: Self.eventBackstop))
        XCTAssertEqual(find("report-title").label, reportTitle)
        assertLinkedScreen(["report-detail-view"], "The report link should open the report")
    }

    func testConversationTapsAndLinkOpenTheConversation() {
        guard let hubId = linksHub() else { return }
        launchAsAdminWithAPI(hubId: hubId)
        let conversationId = simulateIncomingMessage(hubId: hubId).conversationId
        XCTAssertFalse(conversationId.isEmpty, "The conversation should be created")
        startFromAnotherTab()

        for type in ["message", "assignment"] {
            tapNotification(type, entity: conversationId)
            // The header appears only once the conversation itself has loaded.
            assertLinkedScreen(["conversation-channel-header"], "A \(type) tap should open the conversation")
        }
        follow("llamenos://conversations/\(conversationId)")
        assertLinkedScreen(["conversation-channel-header"], "The conversation link should open it")
    }

    func testVoicemailTapAndCallLinkOpenTheCall() {
        guard let hubId = linksHub() else { return }
        launchAsAdminWithAPI(hubId: hubId)
        let callId = simulateIncomingCall(callerNumber: "+15551230001", hubId: hubId).callId
        XCTAssertFalse(callId.isEmpty, "The call should be created")
        XCTAssertEqual(simulateVoicemail(callId: callId), "unanswered", "The call should be left as a voicemail")
        startFromAnotherTab()

        tapNotification("voicemail", entity: callId)
        assertLinkedScreen(["call-detail-view"], "A voicemail tap should open the call")
        follow("llamenos://calls/\(callId)")
        assertLinkedScreen(["call-detail-view"], "The call link should open the call")

        follow("llamenos://calls/no-such-call")
        assertLinkedScreen(["linked-item-unavailable"], "An item that does not exist should say so")
    }

    func testCaseLinkOpensTheCase() {
        guard let hubId = TestAdminAPI.createHub(
            name: "ios-links-\(UUID().uuidString.prefix(8))", baseURL: testHubURL
        ) else { return }
        TestAdminAPI.setCaseManagement(enabled: true, hubId: hubId, baseURL: testHubURL)
        TestAdminAPI.applyTemplate("jail-support", hubId: hubId, baseURL: testHubURL)
        launchAsAdminWithAPI(hubId: hubId)

        let title = "Linked case \(UUID().uuidString.prefix(8))"
        var caseId = ""
        given("a case in the hub") {
            follow("llamenos://cases")
            assertShows(["case-empty-state"], "Cases should be ready and empty")
            tapWhenSettled(app.buttons["case-new-btn"])
            tapWhenSettled(find("case-type-picker"))
            tapWhenSettled(app.buttons["case-type-option-arrest_case"])
            typeText(title, into: find("case-title-input"))
            XCTAssertTrue(awaitCondition(timeout: Self.eventBackstop) {
                self.find("case-title-input").value as? String == title
            }, "The title should be entered before Create")
            tapWhenSettled(find("case-create-submit"))
            assertGone("create-case-sheet")
            caseId = rowId("case-list-row-")
        }
        follow("llamenos://settings")
        assertShows(["settings-account-link"], "Start from another tab")

        follow("llamenos://cases/\(caseId)")

        XCTAssertTrue(find("case-detail-title").waitForExistence(timeout: Self.eventBackstop))
        XCTAssertTrue(find("case-detail-title").label.contains(title), "The linked case should open")
        assertLinkedScreen(["case-detail-header"], "The case link should open the case")
    }

    // MARK: - Locked

    private func submitCredential() {
        typeText("12345678\n", into: find("pin-input"))
    }

    /// A real identity on a hub URL nothing answers, which onboarding accepts only when told
    /// to: only an identity with a stored PIN can be unlocked again, and every request fails.
    private func onboardAgainstAnUnreachableHub() {
        app.launchArguments.append("--test-skip-hub-validation")
        launchClean()
        // Every field here is submitted with Return: the link field takes height above the
        // screen, so what a button or a tap outside a field would reach is not the same.
        typeText("https://test.example.org\n", into: find("hub-url-input"))
        scrollAndTap("create-identity")
        submitCredential() // set
        submitCredential() // confirm
        XCTAssertTrue(find("dashboard-title").waitForExistence(timeout: Self.eventBackstop))
    }

    private func lock() {
        // Lock lives on the dashboard.
        tapNotification("incoming_call")
        tapWhenSettled(find("lock-app"))
        XCTAssertTrue(find("pin-input").waitForExistence(timeout: Self.eventBackstop))
    }

    /// A tap or link while locked opens after unlock, and shows nothing before it.
    func testATapOrLinkWhileLockedOpensAfterUnlock() {
        onboardAgainstAnUnreachableHub()

        for (destination, identifiers) in [
            ("llamenos://settings", ["settings-account-link"]),
            ("llamenos://test-notification-tap?deepLinkType=shift_reminder",
             ["clock-in-button", "clock-out-button"]),
        ] {
            lock()

            follow(destination)
            XCTAssertFalse(find("main-tab-view").exists, "\(destination): nothing opens while locked")

            submitCredential()
            assertShows(identifiers, "\(destination): should open after unlock")
        }

        then("the newest of two taps is the one that opens") {
            lock()
            tapNotification("message", entity: "conversation-1")
            tapNotification("incident")
            submitCredential()
            assertShows(["incidents-empty", "incidents-list"], "The incident tap was the newer one")
            tapWhenSettled(find("incidents-close"))
            assertGone("incidents-close")
            XCTAssertFalse(find("linked-screen").exists, "The older tap should be gone")
        }
    }

    // MARK: - What cannot be loaded

    func testWhatCannotBeLoadedSaysSoAndOffersARetry() {
        onboardAgainstAnUnreachableHub()

        then("a linked item that fails to load can be tried again") {
            follow("llamenos://reports/report-1")
            tapWhenSettled(find("linked-item-retry"))
            assertLinkedScreen(["linked-item-retry"], "The retry should fail and be offered again")
        }
        then("a tap for another hub that cannot be confirmed says so, and can be tried again") {
            follow("llamenos://test-notification-tap?deepLinkType=message&deepLinkEntityId=c-1&hubId=another-hub")
            tapWhenSettled(find("linked-hub-retry"))
            assertLinkedScreen(["linked-hub-retry"], "The retry should fail and be offered again")
        }
    }
}

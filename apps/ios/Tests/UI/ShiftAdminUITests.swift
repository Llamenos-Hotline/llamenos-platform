import CryptoKit
import XCTest

/// XCUITest suite for the iOS shift admin surfaces (#752, #2206): the schedule,
/// ring groups, the fallback ring group, shift overrides, join/leave request review, and
/// availability blocks.
///
/// Every mutation test drives the UI and then asserts the SERVER state via
/// TestAdminAPI re-reads — a volunteer added to the fallback group must be in
/// it when re-read, an approved join request must have changed the shift
/// roster. Element-existence assertions alone would pass against a client that
/// only pretended to save.
final class ShiftAdminUITests: BaseUITest {

    // MARK: - Server State Helpers

    /// Pubkeys of the hub members registered under `name`.
    private func memberPubkeys(named name: String, file: StaticString = #filePath, line: UInt = #line) -> Set<String> {
        guard let data = TestAdminAPI.send("GET", "/api/hubs/\(testHubId)/users", baseURL: testHubURL, file: file, line: line),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let users = json["users"] as? [[String: Any]] else {
            XCTFail("Could not read hub members", file: file, line: line)
            return []
        }
        return Set(users.filter { $0["name"] as? String == name }.compactMap { $0["pubkey"] as? String })
    }

    /// Launch as admin and return the pubkey this launch registered.
    ///
    /// Every launch registers a fresh identity under the same name
    /// ("iOS UI Test Admin" — registerTestIdentity in AppState) into the class's
    /// shared hub, so by the second test the name matches several members and
    /// says nothing about which one is this launch. This launch's identity is
    /// the one member that did not exist before it — the pubkey the server
    /// stamps on the app's own requests (join requests, availability blocks).
    private func launchAsAdminReturningPubkey(file: StaticString = #filePath, line: UInt = #line) -> String {
        let name = "iOS UI Test Admin"
        let before = memberPubkeys(named: name, file: file, line: line)
        launchAsAdminWithAPI()
        let registered = memberPubkeys(named: name, file: file, line: line).subtracting(before)
        guard registered.count == 1, let pubkey = registered.first else {
            XCTFail("Expected this launch to register exactly one '\(name)' member, found \(registered.count)", file: file, line: line)
            return ""
        }
        return pubkey
    }

    /// Wait until a server-state predicate holds, failing after `timeout`.
    /// UI mutations complete asynchronously, so a single immediate read races
    /// the write. XCTWaiter re-evaluates the predicate while it spins the run
    /// loop, so the wait ends on the condition rather than on a fixed delay.
    private func waitForServerState(
        timeout: TimeInterval = 15,
        file: StaticString = #filePath,
        line: UInt = #line,
        _ predicate: @escaping () -> Bool
    ) {
        let reached = XCTNSPredicateExpectation(
            predicate: NSPredicate { _, _ in predicate() },
            object: nil
        )
        XCTAssertEqual(
            XCTWaiter().wait(for: [reached], timeout: timeout),
            .completed,
            "Server state did not reach the expected value within \(timeout)s",
            file: file,
            line: line
        )
    }

    private func jsonObject(_ data: Data?, _ key: String, file: StaticString = #filePath, line: UInt = #line) -> [[String: Any]] {
        guard let data,
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let array = json[key] as? [[String: Any]] else {
            XCTFail("Malformed response reading '\(key)'", file: file, line: line)
            return []
        }
        return array
    }

    private func tapElement(withIdentifierPrefix prefix: String, timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line) {
        let element = scrollToMatch(NSPredicate(format: "identifier BEGINSWITH %@", prefix))
        guard element.waitForExistence(timeout: timeout) else {
            XCTFail("Element with identifier prefix '\(prefix)' should exist", file: file, line: line)
            return
        }
        element.tap()
    }

    // MARK: - Permission Gating

    /// A volunteer holds none of the shift admin permissions, so the Manage
    /// entry point must not render — the admin surfaces are unreachable.
    func testVolunteerCannotReachShiftAdminSurfaces() {
        given("I am authenticated as a volunteer") {
            launchAsVolunteerWithAPI()
        }
        when("I navigate to the Shifts tab") {
            navigateToShifts()
        }
        then("the shift admin entry point is absent") {
            XCTAssertFalse(
                find("shifts-admin-link").waitForExistence(timeout: 5),
                "Volunteer must not see the shift admin (Manage) entry point"
            )
        }
        and("my volunteer self-service availability section is present") {
            // The section sits below the seven weekday sections, and a List only
            // instantiates rows near the viewport — it does not exist until it
            // is scrolled to.
            XCTAssertTrue(
                scrollToFind("availability-section", maxSwipes: 8).exists,
                "Volunteers keep the availability self-service section (shifts:set-availability)"
            )
        }
    }

    /// An admin sees the Manage entry and, inside it, all five shift admin
    /// surfaces: schedule, ring groups, fallback group, overrides, requests.
    func testAdminSeesAllShiftAdminSurfaces() {
        given("I am authenticated as an admin") {
            launchAsAdminWithAPI()
        }
        when("I open shift management from the Shifts tab") {
            navigateToShifts()
            let manageLink = find("shifts-admin-link")
            XCTAssertTrue(manageLink.waitForExistence(timeout: 10), "Admin should see the Manage button")
            manageLink.tap()
        }
        then("all five shift admin surfaces are listed") {
            for identifier in [
                "shift-admin-schedule-link",
                "shift-admin-ring-groups-link",
                "shift-admin-fallback-link",
                "shift-admin-overrides-link",
                "shift-admin-requests-link",
            ] {
                XCTAssertTrue(
                    find(identifier).waitForExistence(timeout: 10),
                    "\(identifier) should be listed in shift admin"
                )
            }
        }
    }

    // MARK: - Schedule

    /// The hub's shift named `name`, as the server holds it.
    private func serverShift(named name: String) -> [String: Any]? {
        jsonObject(
            TestAdminAPI.send("GET", "/api/hubs/\(testHubId)/shifts", baseURL: testHubURL),
            "shifts"
        ).first { $0["encryptedName"] as? String == name }
    }

    /// Create a 09:00-17:00 weekday shift through the API and return its id.
    private func seedShift(named name: String) -> String {
        let id = UUID().uuidString.lowercased()
        XCTAssertNotNil(TestAdminAPI.send(
            "POST", "/api/hubs/\(testHubId)/shifts",
            [
                "id": id,
                "encryptedName": name,
                "startTime": "09:00",
                "endTime": "17:00",
                "days": [1, 2, 3, 4, 5],
                "userPubkeys": [],
            ],
            baseURL: testHubURL
        ), "Could not create shift via API")
        return id
    }

    private func openShiftSchedule() {
        navigateToShifts()
        find("shifts-admin-link").tap()
        find("shift-admin-schedule-link").tap()
    }

    /// An admin stands up a schedule from iOS alone: the server must hold the shift with the
    /// hours, weekdays and roster chosen in the form.
    func testCreateShiftPersistedOnServer() {
        let name = "Weekend Cover \(UUID().uuidString.prefix(8))"
        var appPubkey = ""

        given("I am an admin on the shift schedule") {
            appPubkey = launchAsAdminReturningPubkey()
            openShiftSchedule()
        }
        when("I create a shift, add Saturday and put myself on it") {
            let create = find("shift-create-button")
            XCTAssertTrue(create.waitForExistence(timeout: 10), "Admin should be offered a new shift")
            create.tap()
            let nameInput = find("shift-form-name")
            XCTAssertTrue(nameInput.waitForExistence(timeout: 5))
            typeText(name, into: nameInput)
            scrollAndTap("shift-form-day-6")
            scrollAndTap("shift-form-user-\(appPubkey)")
            find("shift-form-save").tap()
        }
        then("the server schedules it with me on it") {
            waitForServerState {
                guard let shift = self.serverShift(named: name) else { return false }
                return shift["startTime"] as? String == "09:00"
                    && shift["endTime"] as? String == "17:00"
                    && shift["days"] as? [Int] == [1, 2, 3, 4, 5, 6]
                    && shift["userPubkeys"] as? [String] == [appPubkey]
            }
        }
    }

    /// Editing changes what was changed and nothing else: the start hour and a weekday.
    func testEditShiftPersistedOnServer() {
        let name = "Day Desk \(UUID().uuidString.prefix(8))"
        var shiftId = ""

        given("a shift exists and I am an admin on the schedule") {
            shiftId = seedShift(named: name)
            launchAsAdminWithAPI()
            openShiftSchedule()
        }
        when("I move its start an hour later and drop Monday") {
            let edit = scrollToFind("shift-edit-\(shiftId)", maxSwipes: 8)
            XCTAssertTrue(edit.exists, "The shift should offer editing")
            edit.tap()
            let startTime = app.datePickers["shift-form-start-time"]
            XCTAssertTrue(startTime.waitForExistence(timeout: 10))
            startTime.buttons.firstMatch.tap()
            let hourWheel = app.pickerWheels.element(boundBy: 0)
            XCTAssertTrue(hourWheel.waitForExistence(timeout: 5), "The time wheels should open")
            hourWheel.adjust(toPickerWheelValue: "10")
            // Closes the time popover. The dismiss region is a full-screen button: its
            // centre lies under the popover, and a tap low down reaches the weekday row
            // behind it, so tap the empty strip between the sheet's toolbar and the form.
            app.buttons["PopoverDismissRegion"]
                .coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.16))
                .tap()
            XCTAssertTrue(hourWheel.waitForNonExistence(timeout: 5), "The time wheels should close")
            scrollAndTap("shift-form-day-1")
            find("shift-form-save").tap()
        }
        then("the server holds the new hour and days, and the same end time") {
            waitForServerState {
                guard let shift = self.serverShift(named: name) else { return false }
                return shift["startTime"] as? String == "10:00"
                    && shift["endTime"] as? String == "17:00"
                    && shift["days"] as? [Int] == [2, 3, 4, 5]
            }
        }
    }

    /// Deleting asks first, and only the confirmation removes the shift from the server.
    func testDeleteShiftRemovesItFromServer() {
        let name = "Retired Shift \(UUID().uuidString.prefix(8))"
        var shiftId = ""

        given("a shift exists and I am an admin on the schedule") {
            shiftId = seedShift(named: name)
            launchAsAdminWithAPI()
            openShiftSchedule()
        }
        when("I delete it and confirm") {
            let delete = scrollToFind("shift-delete-\(shiftId)", maxSwipes: 8)
            XCTAssertTrue(delete.exists, "The shift should offer deletion")
            delete.tap()
            let confirm = find("confirm-delete-shift-button")
            XCTAssertTrue(confirm.waitForExistence(timeout: 5), "Deletion should ask first")
            XCTAssertNotNil(serverShift(named: name), "Nothing is deleted before the confirmation")
            confirm.tap()
        }
        then("the server no longer schedules it") {
            waitForServerState { self.serverShift(named: name) == nil }
        }
    }

    // MARK: - Ring Groups

    /// Create a ring group through the UI, then prove it exists by re-reading
    /// the ring group list from the server.
    func testCreateRingGroupPersistedOnServer() {
        let groupName = "Night Owls \(Int(Date().timeIntervalSince1970))"

        given("I am an admin on the ring groups screen") {
            launchAsAdminWithAPI()
            navigateToShifts()
            find("shifts-admin-link").tap()
            find("shift-admin-ring-groups-link").tap()
        }
        when("I create a ring group") {
            XCTAssertTrue(find("ring-group-create-button").waitForExistence(timeout: 10))
            find("ring-group-create-button").tap()
            let nameInput = find("ring-group-name-input")
            XCTAssertTrue(nameInput.waitForExistence(timeout: 5))
            typeText(groupName, into: nameInput)
            find("ring-group-save-button").tap()
        }
        then("the group is listed by the server") {
            waitForServerState {
                let groups = self.jsonObject(
                    TestAdminAPI.send("GET", "/api/hubs/\(self.testHubId)/ring-groups", baseURL: self.testHubURL),
                    "ringGroups"
                )
                return groups.contains { $0["encryptedName"] as? String == groupName }
            }
        }
    }

    /// Add a member to a ring group through the UI; the member must be in the
    /// group's membership when re-read from the server (this is the set routing
    /// resolves for shifts that use the group).
    func testRingGroupMemberAddPersistedOnServer() {
        var groupId = ""
        var appPubkey = ""

        given("a ring group exists and I am an admin") {
            guard let data = TestAdminAPI.send(
                "POST", "/api/hubs/\(testHubId)/ring-groups",
                ["id": UUID().uuidString, "encryptedName": "On-call"],
                baseURL: testHubURL
            ), let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                let id = json["id"] as? String else {
                XCTFail("Could not create ring group via API")
                return
            }
            groupId = id
            appPubkey = launchAsAdminReturningPubkey()
        }
        when("I add myself to the group through the UI") {
            navigateToShifts()
            find("shifts-admin-link").tap()
            find("shift-admin-ring-groups-link").tap()
            let row = find("ring-group-row-\(groupId)")
            XCTAssertTrue(row.waitForExistence(timeout: 10), "Ring group row should be listed")
            row.tap()
            tapElement(withIdentifierPrefix: "ring-group-add-member-\(appPubkey)")
        }
        then("the server lists me as a member of the group") {
            waitForServerState {
                guard let data = TestAdminAPI.send(
                    "GET", "/api/hubs/\(self.testHubId)/ring-groups/\(groupId)",
                    baseURL: self.testHubURL
                ), let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                    let members = json["members"] as? [[String: Any]] else {
                    return false
                }
                return members.contains { $0["pubkey"] as? String == appPubkey }
            }
        }
    }

    // MARK: - Fallback Group (routing effect)

    /// The fallback group is what catches calls when no schedule matches, so
    /// the assertion is about the server's routing state, not the UI: after
    /// toggling a volunteer in, a fresh GET of /shifts/fallback must contain
    /// their pubkey (epic 370 — changes take effect on routing immediately).
    func testFallbackGroupAssignmentPersistsOnServer() {
        var appPubkey = ""

        given("I am an admin with an empty fallback group") {
            appPubkey = launchAsAdminReturningPubkey()
        }
        when("I add myself to the fallback group through the UI") {
            navigateToShifts()
            find("shifts-admin-link").tap()
            find("shift-admin-fallback-link").tap()
            let row = scrollToFind("fallback-user-row-\(appPubkey)", maxSwipes: 8)
            XCTAssertTrue(row.exists, "Own user row should exist in the fallback picker")
            row.tap()
        }
        then("a fresh server read of the fallback group contains me") {
            waitForServerState {
                guard let data = TestAdminAPI.send(
                    "GET", "/api/hubs/\(self.testHubId)/shifts/fallback",
                    baseURL: self.testHubURL
                ), let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                    let pubkeys = json["userPubkeys"] as? [String] else {
                    return false
                }
                return pubkeys.contains(appPubkey)
            }
        }
    }

    // MARK: - Shift Overrides

    /// Create a cancel override for today through the UI, then verify the
    /// server lists it in today's range.
    func testCreateOverridePersistedOnServer() {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "yyyy-MM-dd"
        let today = formatter.string(from: Date())

        given("I am an admin on the overrides screen") {
            launchAsAdminWithAPI()
            navigateToShifts()
            find("shifts-admin-link").tap()
            find("shift-admin-overrides-link").tap()
        }
        when("I create a cancel override for today") {
            XCTAssertTrue(find("override-create-button").waitForExistence(timeout: 10))
            find("override-create-button").tap()
            // Defaults: today's date, "cancel" type, all shifts.
            let saveButton = find("override-save-button")
            XCTAssertTrue(saveButton.waitForExistence(timeout: 5))
            saveButton.tap()
        }
        then("the server lists a cancel override for today") {
            waitForServerState {
                let overrides = self.jsonObject(
                    TestAdminAPI.send(
                        "GET",
                        "/api/hubs/\(self.testHubId)/shifts/overrides?from=\(today)&to=\(today)",
                        baseURL: self.testHubURL
                    ),
                    "overrides"
                )
                return overrides.contains {
                    $0["date"] as? String == today && $0["type"] as? String == "cancel"
                }
            }
        }
    }

    // MARK: - Join/Leave Requests (routing effect)

    /// The full request loop on one device: the app's user requests to join a
    /// shift from the volunteer-facing schedule, the admin side approves it,
    /// and the shift roster read back from the server must now contain that
    /// user — approval is what changes who gets rung.
    func testApproveJoinRequestAddsVolunteerToShiftRoster() {
        var shiftId = ""
        var appPubkey = ""

        given("a shift exists and I am an admin") {
            guard let data = TestAdminAPI.send(
                "POST", "/api/hubs/\(testHubId)/shifts",
                [
                    "id": UUID().uuidString,
                    "encryptedName": "Coverage Gap",
                    // start == end is the app's 24-hour shift; "23:59" is off shift
                    // for the last minute of every UTC day (#2693).
                    "startTime": "00:00",
                    "endTime": "00:00",
                    "days": [0, 1, 2, 3, 4, 5, 6],
                    "userPubkeys": [],
                ],
                baseURL: testHubURL
            ), let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                let id = json["id"] as? String else {
                XCTFail("Could not create shift via API")
                return
            }
            shiftId = id
            appPubkey = launchAsAdminReturningPubkey()
        }
        when("I request to join the shift and approve the request as admin") {
            navigateToShifts()
            let signUp = scrollToFind("signup-shift-\(shiftId)", maxSwipes: 8)
            XCTAssertTrue(signUp.exists, "Sign Up button should exist for the shift")
            signUp.tap()

            // The same admin now reviews the request they just submitted.
            find("shifts-admin-link").tap()
            find("shift-admin-requests-link").tap()
            tapElement(withIdentifierPrefix: "request-approve-")
        }
        then("the shift roster on the server now contains me") {
            waitForServerState {
                let shifts = self.jsonObject(
                    TestAdminAPI.send("GET", "/api/hubs/\(self.testHubId)/shifts", baseURL: self.testHubURL),
                    "shifts"
                )
                guard let shift = shifts.first(where: { $0["id"] as? String == shiftId }),
                      let roster = shift["userPubkeys"] as? [String] else {
                    return false
                }
                return roster.contains(appPubkey)
            }
        }
    }

    // MARK: - Availability Blocks

    /// Create an availability block through the volunteer self-service section,
    /// then verify the server's availability list contains a block for this
    /// user (routing excludes blocked volunteers).
    func testCreateAvailabilityBlockPersistedOnServer() {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "yyyy-MM-dd"
        let today = formatter.string(from: Date())
        var appPubkey = ""

        given("I am an admin on the Shifts tab") {
            appPubkey = launchAsAdminReturningPubkey()
            navigateToShifts()
        }
        when("I mark myself unavailable for today") {
            let addButton = scrollToFind("availability-add-button", maxSwipes: 8)
            XCTAssertTrue(addButton.exists, "Add Availability Block button should exist")
            addButton.tap()
            // Defaults: today through today, no reason.
            let saveButton = find("availability-save-button")
            XCTAssertTrue(saveButton.waitForExistence(timeout: 5))
            saveButton.tap()
        }
        then("the server's availability list contains a block for me covering today") {
            waitForServerState {
                let blocks = self.jsonObject(
                    TestAdminAPI.send(
                        "GET",
                        "/api/hubs/\(self.testHubId)/shifts/availability?from=\(today)&to=\(today)",
                        baseURL: self.testHubURL
                    ),
                    "blocks"
                )
                return blocks.contains { block in
                    guard let start = block["startDate"] as? String,
                          let end = block["endDate"] as? String else { return false }
                    return block["userPubkey"] as? String == appPubkey && start <= today && end >= today
                }
            }
        }
    }

    /// #2777: a typed reason reaches the server only as ciphertext with reader
    /// envelopes, and the author's own device still reads it back.
    func testAvailabilityReasonIsSealedOnServerAndReadableInApp() {
        let reason = "court date \(UUID().uuidString.prefix(8))"
        var appPubkey = ""

        given("I am an admin on the Shifts tab") {
            appPubkey = launchAsAdminReturningPubkey()
            navigateToShifts()
        }
        when("I mark myself unavailable today with a reason") {
            let addButton = scrollToFind("availability-add-button", maxSwipes: 8)
            XCTAssertTrue(addButton.exists, "Add Availability Block button should exist")
            addButton.tap()
            let reasonField = find("availability-reason-input")
            XCTAssertTrue(reasonField.waitForExistence(timeout: 5))
            reasonField.tap()
            reasonField.typeText(reason)
            let saveButton = find("availability-save-button")
            XCTAssertTrue(saveButton.waitForExistence(timeout: 5))
            saveButton.tap()
        }
        then("the server holds a sealed reason that does not contain the text") {
            waitForServerState {
                // TestAdminAPI is not the app user, so read the hub-wide list.
                let blocks = self.jsonObject(
                    TestAdminAPI.send(
                        "GET",
                        "/api/hubs/\(self.testHubId)/shifts/availability?from=2000-01-01&to=2100-12-31",
                        baseURL: self.testHubURL
                    ),
                    "blocks"
                )
                return blocks.contains { block in
                    guard block["userPubkey"] as? String == appPubkey,
                          let sealed = block["encryptedReason"] as? [String: Any],
                          let ciphertext = sealed["encryptedContent"] as? String,
                          let envelopes = sealed["envelopes"] as? [[String: Any]] else { return false }
                    let raw = (try? JSONSerialization.data(withJSONObject: block)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
                    return !envelopes.isEmpty && !ciphertext.isEmpty && !raw.contains(reason)
                }
            }
        }
        and("the app shows the reason it typed") {
            XCTAssertTrue(
                app.staticTexts[reason].waitForExistence(timeout: 10),
                "The author's device should open its own sealed reason"
            )
        }
    }
}

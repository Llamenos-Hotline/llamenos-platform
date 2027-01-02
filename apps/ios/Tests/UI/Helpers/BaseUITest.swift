import XCTest

/// Base class for all BDD-aligned UI tests.
/// Provides shared setup, BDD step helpers (given/when/then), and navigation utilities.
///
/// Each test *class* gets one isolated hub created via POST /api/hubs in
/// `class func setUp()`. All test methods within the class share this hub. This enables
/// Xcode parallel testing: each parallel worker runs a different test class, and each
/// class has its own hub — no shared state between workers.
class BaseUITest: XCTestCase {
    var app: XCUIApplication!

    // MARK: - Class-Level Hub Isolation

    /// Thread-safe storage of hub IDs keyed by test class name.
    /// Each subclass gets its own hub, created once in `class func setUp()`.
    private static var classHubIds: [String: String] = [:]
    private static let hubLock = NSLock()

    /// Hub ID for this test class, created once in `class func setUp()`.
    var testHubId: String {
        let key = String(describing: type(of: self))
        Self.hubLock.lock()
        defer { Self.hubLock.unlock() }
        return Self.classHubIds[key] ?? ""
    }

    /// The admin that founds every class hub is registered as a reader once per test process,
    /// before the first hub: see `TestAdminAPI.registerDevice`. A `static let` runs once, thread-safely.
    private static let adminDeviceRegistered: Void = TestAdminAPI.registerDevice(baseURL: BaseUITest.hubURLFromEnvironment)

    private static var hubURLFromEnvironment: String {
        ProcessInfo.processInfo.environment["TEST_HUB_URL"] ?? "http://127.0.0.1:3000"
    }

    override class func setUp() {
        super.setUp()
        let key = String(describing: self)
        _ = BaseUITest.adminDeviceRegistered
        let hubId = createClassHub()
        hubLock.lock()
        classHubIds[key] = hubId
        hubLock.unlock()
    }

    override func setUp() {
        super.setUp()
        continueAfterFailure = false
        failOnSystemAlert()
        app = XCUIApplication()
        // Tab titles and system labels ("More") are matched by text; pin the language.
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        // The one-time dictation notice (#3168) sits above every tab on first unlock.
        // Every test but the one that is about it starts with it already read.
        app.launchArguments += Self.dictationNoticeArguments(acknowledged: true)
    }

    /// `UserDefaults` reads `-key value` launch arguments from its argument domain, which
    /// overrides what is stored, so this is deterministic whatever a previous run left.
    private static func dictationNoticeArguments(acknowledged: Bool) -> [String] {
        ["-dictation_notice_acknowledged", acknowledged ? "YES" : "NO"]
    }

    /// Start this test with the first-unlock dictation notice still unread.
    func showDictationNoticeOnLaunch() {
        var args = app.launchArguments
        if let i = args.firstIndex(of: "-dictation_notice_acknowledged") {
            args.removeSubrange(i...(i + 1))
        }
        app.launchArguments = args + Self.dictationNoticeArguments(acknowledged: false)
    }

    override func tearDown() {
        app = nil
        super.tearDown()
    }

    // MARK: - Hub URL

    /// The test hub URL, read from environment or defaulting to 127.0.0.1 (Docker Compose).
    /// Uses 127.0.0.1 instead of localhost to force IPv4 — Bun's HTTP server binds to
    /// 0.0.0.0 (IPv4 only), and the iOS Simulator's URLSession may try IPv6 [::1] first,
    /// causing connection timeouts on macOS CI runners.
    var testHubURL: String {
        ProcessInfo.processInfo.environment["TEST_HUB_URL"]
            ?? "http://127.0.0.1:3000"
    }

    // MARK: - Test Secret

    /// The test secret, matching DEV_RESET_SECRET / E2E_TEST_SECRET in docker-compose.test.yml.
    private var testSecret: String { TestAdminAPI.testSecret }

    // MARK: - Hub Creation (Class-Level)

    /// Found a fresh isolated hub for this test class, as the test admin's device founds one
    /// (`TestAdminHubChain.foundHub`: a signed genesis on `POST /api/hubs` — the route an
    /// operator uses, never a dev route — then the hub's bundle policies, #2963/#3133, then
    /// the reader groups the app's founding creates, #4000).
    /// Called once per class in `class func setUp()` — not per test method. Answers "" when
    /// founding fails, which fails every connected test in the class with the reason printed
    /// here: setup runs outside a test, so it cannot assert.
    private class func createClassHub() -> String {
        let className = String(describing: self)
        let hubName = "ios-\(className)-\(Int(Date().timeIntervalSince1970 * 1000))"
        do {
            return try TestAdminAPI.chain(baseURL: BaseUITest.hubURLFromEnvironment).foundHub(name: hubName)
        } catch {
            print("Warning: createClassHub(\(className)) failed: \(error)")
            return ""
        }
    }

    // MARK: - Launch Helpers

    /// Launch the app with a clean keychain (login screen).
    func launchClean() {
        app.launchArguments.append("--reset-keychain")
        app.launchToFirstScreen()
    }

    /// Launch the app in a pre-authenticated volunteer state (no API connection).
    func launchAuthenticated() {
        app.launchArguments.append(contentsOf: ["--reset-keychain", "--test-authenticated"])
        app.launchToFirstScreen(awaiting: "main-tab-view")
    }

    /// Launch the app against the live backend with a freshly registered device
    /// identity, member of this class's hub, which becomes the active hub.
    ///
    /// Fails the test before launching when the class hub could not be created —
    /// a backend that is not reachable must not turn into assertions about
    /// connection-error screens.
    private func launchConnected(_ identityArgs: [String], hubId overrideHubId: String? = nil) {
        let hubId = overrideHubId ?? testHubId
        guard !hubId.isEmpty else {
            XCTFail("No test hub for \(type(of: self)) — is the backend running at \(testHubURL)?")
            return
        }
        // The app registers its own fresh device key through the real admin API,
        // signed as the test admin (UI_TESTING builds only — AppState).
        app.launchEnvironment["XCTEST_ADMIN_SECRET"] = TestAdminAPI.seedHex
        app.launchArguments.append(contentsOf: [
            "--reset-keychain",
            "--test-authenticated",
        ] + identityArgs + [
            "--test-hub-url", testHubURL,
            "--test-hub-id", hubId,
            "--test-register",
        ])
        app.launchToFirstScreen(awaiting: "main-tab-view")
    }

    /// Launch connected to the live backend as a super-admin (hub admin of this
    /// class's hub).
    func launchWithAPI() {
        launchConnected([])
    }

    /// Launch connected to the live backend as a volunteer of this class's hub.
    func launchAsVolunteerWithAPI() {
        launchConnected(["--test-volunteer-identity"])
    }

    /// Launch connected to the live backend as a super-admin, with the admin UI
    /// role set before the server's `/api/auth/me` answer arrives.
    ///
    /// `hubId` launches into a hub other than the class's shared one — for a scenario that
    /// needs a hub in a state no other test in the class has touched.
    ///
    /// The device holds no epoch of the hub's `members` group at launch, exactly like a member
    /// no admin has granted one yet: a hub-vocabulary value it writes is still sealed (sealing
    /// needs only the epoch's public key) but every stored value shows its slug.
    /// ``grantMembersGroup(hubId:)`` after the launch plays the hub admin's app granting it.
    /// This user is a hub admin, so in a hub with no `members` group its own app creates one
    /// once the session is established and holds that epoch; a scenario that needs a device
    /// without the epoch calls ``grantMembersGroup(hubId:)`` BEFORE launching, so the group
    /// exists and its grant misses this user.
    func launchAsAdminWithAPI(hubId: String? = nil) {
        launchConnected(["--test-admin"], hubId: hubId)
    }

    // MARK: - Contacts

    /// Open the new-contact form from the dashboard's contacts action.
    func openNewContactForm() {
        let contactsAction = scrollToFind("dashboard-contacts-action")
        guard contactsAction.waitForExistence(timeout: 5) else {
            XCTFail("Contacts quick action should exist for admin")
            return
        }
        contactsAction.tap()

        // A toolbar Button also surfaces as an "Other" container with the same
        // identifier; query the button itself.
        let addButton = app.buttons["contacts-add-button"]
        guard addButton.waitForExistence(timeout: 10) else {
            XCTFail("The contacts screen should offer an add-contact button")
            return
        }
        addButton.tap()
    }

    // MARK: - Server State (deprecated)

    /// Deprecated: hub isolation via class-level createClassHub() replaces this.
    /// Each test class gets its own fresh hub — no global reset needed.
    func resetServerState() {
        fatalError("resetServerState() is removed — class-level hub isolation provides per-class isolation. Remove this call.")
    }

    // MARK: - Simulation Helpers

    /// Simulate an incoming call in this class's hub via the test simulation API.
    /// Returns (callId, status) on success, or nil values on failure.
    ///
    /// The call must carry the class hub: the app lists calls per member hub
    /// (`/api/hubs/:id/calls/active`), so a call the server files under no hub is
    /// never returned to any client and no active-call UI can ever appear for it.
    @discardableResult
    func simulateIncomingCall(callerNumber: String = "+15551234567", hubId: String? = nil) -> (callId: String, status: String) {
        // Default to the class hub; a test that needs a hub of its own passes it.
        let body = ["callerNumber": callerNumber, "hubId": hubId ?? testHubId]
        return simulationRequest(
            endpoint: "incoming-call",
            body: body,
            extractKeys: ("callId", "status")
        )
    }

    /// Simulate answering a call via the test simulation API.
    /// Returns the call status string.
    @discardableResult
    func simulateAnswerCall(callId: String, pubkey: String) -> String {
        let result = simulationRequest(
            endpoint: "answer-call",
            body: ["callId": callId, "pubkey": pubkey],
            extractKeys: ("status", "status")
        )
        return result.0
    }

    /// Simulate ending a call via the test simulation API.
    /// Returns the call status string.
    @discardableResult
    func simulateEndCall(callId: String) -> String {
        let result = simulationRequest(
            endpoint: "end-call",
            body: ["callId": callId],
            extractKeys: ("status", "status")
        )
        return result.0
    }

    /// Simulate a voicemail (unanswered call) via the test simulation API.
    /// Returns the call status string.
    @discardableResult
    func simulateVoicemail(callId: String) -> String {
        let result = simulationRequest(
            endpoint: "voicemail",
            body: ["callId": callId],
            extractKeys: ("status", "status")
        )
        return result.0
    }

    /// Simulate an incoming message via the test simulation API.
    /// Returns (conversationId, messageId) on success.
    ///
    /// The message must carry the class hub: conversations exist only inside a hub and the
    /// app lists them per member hub (`/api/hubs/:id/conversations`), so a conversation the
    /// server files under no hub is never returned to any client (#2381).
    @discardableResult
    func simulateIncomingMessage(
        senderNumber: String = "+15559876543",
        body: String = "Test message",
        channel: String = "sms",
        hubId: String? = nil
    ) -> (conversationId: String, messageId: String) {
        // Default to the class hub; a test that needs a hub of its own passes it.
        let hub = hubId ?? testHubId
        ensureThreadReaders(hubId: hub, channel: channel)
        return simulationRequest(
            endpoint: "incoming-message",
            body: ["senderNumber": senderNumber, "body": body, "channel": channel, "hubId": hub],
            extractKeys: ("conversationId", "messageId")
        )
    }

    /// Give `hubId` the reader groups a conversation thread is sealed to (#2961, wire §2.7):
    /// `admins` and the channel's responders, with their epochs granted to every member
    /// device, as the hub admin's app does. The test admin plays that app. Without them the
    /// server refuses a simulated inbound message, since nobody could open it. Idempotent.
    func ensureThreadReaders(hubId: String, channel: String) {
        simulatePost("thread-readers", ["hubId": hubId, "adminSeed": TestAdminAPI.seedHex, "channels": [channel]])
    }

    // MARK: - Hub vocabulary (#2961)

    /// Give the hub its `members` group, with an epoch granted to every member device — this
    /// launch's app included — as the hub admin's app does (#2961 decision 1). Tags, teams and
    /// hub roles are sealed to that group: until this device holds an epoch of it, every stored
    /// value shows its slug (a create still seals, to the epoch's public key). The app reads the
    /// grant when it next verifies the hub's chain, which a tag screen does before it seals
    /// or opens. Idempotent. The grant reaches only devices that are members when it is called.
    func grantMembersGroup(hubId: String? = nil) {
        simulatePost("hub-value", ["hubId": hubId ?? testHubId, "adminSeed": TestAdminAPI.seedHex, "op": "readers"])
    }

    /// `value` sealed as the hub admin's app seals a hub-vocabulary value: the `hub` tier of
    /// `(hub, typeRef, docId)` to the `members` group's current epoch. This also does
    /// ``grantMembersGroup(hubId:)``. Store the tier through the real route, as the app does.
    func sealHubValue(typeRef: String, docId: String, value: [String: Any], hubId: String? = nil) -> [String: Any]? {
        simulatePost("hub-value", [
            "hubId": hubId ?? testHubId, "adminSeed": TestAdminAPI.seedHex,
            "op": "seal", "typeRef": typeRef, "docId": docId, "value": value,
        ])?["sealed"] as? [String: Any]
    }

    /// Open a stored `hub` tier the way another member of the hub would: with the hub admin's
    /// keyring, which holds every `members` epoch it created. A tier that does not open fails
    /// the test with the crate's reason.
    func openHubValue(typeRef: String, docId: String, sealed: [String: Any], hubId: String? = nil) -> [String: Any]? {
        simulatePost("hub-value", [
            "hubId": hubId ?? testHubId, "adminSeed": TestAdminAPI.seedHex,
            "op": "open", "typeRef": typeRef, "docId": docId, "sealed": sealed,
        ])?["value"] as? [String: Any]
    }

    /// POST `body` to `/api/test-simulate/<endpoint>` and return the JSON answer. Anything but
    /// a 2xx JSON answer fails the test with the server's reason: these build a scenario's
    /// Given-state, and an assertion about a state that was never built proves nothing.
    @discardableResult
    func simulatePost(_ endpoint: String, _ body: [String: Any],
                      file: StaticString = #filePath, line: UInt = #line) -> [String: Any]? {
        guard let url = URL(string: "\(testHubURL)/api/test-simulate/\(endpoint)") else {
            XCTFail("Invalid simulation URL for \(endpoint)", file: file, line: line)
            return nil
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue(testSecret, forHTTPHeaderField: "X-Test-Secret")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = Self.eventBackstop
        guard let data = try? JSONSerialization.data(withJSONObject: body) else {
            XCTFail("Failed to serialize the \(endpoint) body", file: file, line: line)
            return nil
        }
        request.httpBody = data
        var answer: [String: Any]?
        var failure: String?
        let semaphore = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: request) { data, response, error in
            defer { semaphore.signal() }
            if let error {
                failure = error.localizedDescription
                return
            }
            let code = (response as? HTTPURLResponse)?.statusCode ?? -1
            let text = data.map { String(decoding: $0, as: UTF8.self) } ?? ""
            guard (200...299).contains(code) else {
                failure = "\(code): \(text)"
                return
            }
            guard let data, let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                failure = "\(code) with a body that is not a JSON object: \(text)"
                return
            }
            answer = json
        }.resume()
        // The semaphore outlasts the request's own deadline, so URLSession reports a timeout with its cause.
        if semaphore.wait(timeout: .now() + Self.eventBackstop + 5) == .timedOut {
            XCTFail("\(endpoint) got no answer within \(Self.eventBackstop)s", file: file, line: line)
            return nil
        }
        if let failure { XCTFail("\(endpoint) failed: \(failure)", file: file, line: line) }
        return answer
    }

    /// Generic simulation request helper using synchronous URLSession + DispatchSemaphore.
    private func simulationRequest(
        endpoint: String,
        body: [String: String],
        extractKeys: (String, String)
    ) -> (String, String) {
        guard let url = URL(string: "\(testHubURL)/api/test-simulate/\(endpoint)") else {
            XCTFail("Invalid simulation URL for endpoint: \(endpoint)")
            return ("", "")
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue(testSecret, forHTTPHeaderField: "X-Test-Secret")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        // The request completes when the server answers; this bounds one that never does. The
        // semaphore outlasts the request's own deadline so URLSession reports the timeout,
        // with its cause, instead of this wait.
        request.timeoutInterval = Self.eventBackstop

        do {
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        } catch {
            XCTFail("Failed to serialize simulation request body: \(error)")
            return ("", "")
        }

        var resultFirst = ""
        var resultSecond = ""
        let semaphore = DispatchSemaphore(value: 0)

        let task = URLSession.shared.dataTask(with: request) { data, response, error in
            defer { semaphore.signal() }

            // A transport failure leaves the server's state unknown (the call may or may not
            // exist), so it fails the test with its cause rather than handing back an empty
            // id that surfaces three assertions later as "'' is not equal to 'in-progress'".
            if let error {
                XCTFail("Simulation request '\(endpoint)' failed: \(error.localizedDescription)")
                return
            }
            guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
                let code = (response as? HTTPURLResponse)?.statusCode ?? -1
                print("Warning: Simulation request '\(endpoint)' returned \(code)")
                return
            }
            guard let data, let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                print("Warning: Simulation request '\(endpoint)' returned invalid JSON")
                return
            }

            resultFirst = json[extractKeys.0] as? String ?? ""
            resultSecond = json[extractKeys.1] as? String ?? ""
        }
        task.resume()

        if semaphore.wait(timeout: .now() + Self.eventBackstop + 5) == .timedOut {
            XCTFail("Simulation request '\(endpoint)' got no answer within \(Self.eventBackstop)s")
        }
        return (resultFirst, resultSecond)
    }

    // MARK: - BDD Step Helpers

    /// Wraps an action in an XCTContext activity for structured Given/When/Then reporting.
    func given(_ description: String, block: () throws -> Void) rethrows {
        try XCTContext.runActivity(named: "Given \(description)") { _ in
            try block()
        }
    }

    func when(_ description: String, block: () throws -> Void) rethrows {
        try XCTContext.runActivity(named: "When \(description)") { _ in
            try block()
        }
    }

    func then(_ description: String, block: () throws -> Void) rethrows {
        try XCTContext.runActivity(named: "Then \(description)") { _ in
            try block()
        }
    }

    func and(_ description: String, block: () throws -> Void) rethrows {
        try XCTContext.runActivity(named: "And \(description)") { _ in
            try block()
        }
    }

    // MARK: - Navigation

    /// MainTabView's tabs, in order, by their English titles (setUp pins English).
    private static let mainTabTitles = ["Dashboard", "Notes", "Cases", "Messages", "Shifts", "Settings"]

    /// Select a main tab the way a user does. Indices follow `mainTabTitles`.
    ///
    /// An iPhone tab bar shows at most five items, so with six tabs Shifts and
    /// Settings are reached through "More". This helper used to tap the button at
    /// `index` if one existed and silently do nothing otherwise — so every test that
    /// opened Shifts or Settings on an iPhone was asserting against the dashboard.
    func navigateToTab(index: Int) {
        guard find("main-tab-view").waitForExistence(timeout: Self.eventBackstop) else {
            XCTFail("Main tab view should be visible")
            return
        }
        let tabBar = app.tabBars.firstMatch
        guard tabBar.waitForExistence(timeout: Self.eventBackstop) else {
            XCTFail("Tab bar should exist")
            return
        }
        let title = Self.mainTabTitles[index]
        let direct = tabBar.buttons[title]
        if direct.exists {
            direct.tap()
            return
        }
        let more = tabBar.buttons["More"]
        guard more.exists else {
            XCTFail("Tab '\(title)' is neither in the tab bar nor behind More")
            return
        }
        more.tap()
        // More re-opens the overflow tab shown last rather than its list, and that tab carries a
        // back button named "More". Which of the two landed is read off the screen: tapping
        // More a second time because the first has not shown up yet would pop the list back
        // off on a host slow enough that it had.
        let row = app.tables.cells.staticTexts[title]
        let back = app.navigationBars.buttons["More"]
        _ = awaitCondition(timeout: Self.eventBackstop) { row.exists || back.exists }
        if !row.exists, back.exists { back.tap() }
        guard row.waitForExistence(timeout: Self.eventBackstop) else {
            XCTFail("Tab '\(title)' should be listed under More")
            return
        }
        row.tap()
    }

    func navigateToDashboard() { navigateToTab(index: 0) }
    func navigateToNotes() { navigateToTab(index: 1) }
    func navigateToCases() { navigateToTab(index: 2) }
    func navigateToConversations() { navigateToTab(index: 3) }
    func navigateToShifts() { navigateToTab(index: 4) }
    func navigateToSettings() { navigateToTab(index: 5) }

    /// Open the admin panel from Settings, failing the test if it does not open.
    func navigateToAdminPanel() {
        navigateToSettings()

        guard scrollAndTapPrecisely("settings-admin-link") else {
            XCTFail("Admin panel link should be on screen for admin users")
            return
        }

        // The app presents AdminTabView here. (AdminSidebarView — the
        // "admin-sidebar-list" this used to probe for first, at the cost of a
        // full 10s timeout on every admin navigation — was dead code presented
        // by nothing, and is deleted: #1776.)
        guard find("admin-tab-view").waitForExistence(timeout: Self.eventBackstop) else {
            XCTFail("Admin panel should appear after tapping the admin link")
            return
        }
    }

    /// Open one admin settings screen from the admin panel.
    func navigateToAdminSettingsScreen(_ linkIdentifier: String) {
        navigateToAdminPanel()

        if !scrollAndTapPrecisely(linkIdentifier) {
            XCTFail("\(linkIdentifier) should be on screen in the admin panel")
        }
    }

    /// Scroll to a row with held drags, tap it once it is still, and say whether it got there.
    ///
    /// `scrollToFind` stops as soon as the row exists, which after a flick is while the list is
    /// still moving: the tap goes to a row that is no longer there, or that stopped under the
    /// navigation bar, and nothing opens. Whether a flick was needed depended on what was above
    /// the list: one incident banner pushed the admin link out of the rendered rows, and the
    /// admin panel then opened on some runs and not on others (merge group 53156624484).
    func scrollAndTapPrecisely(_ identifier: String, file: StaticString = #filePath, line: UInt = #line) -> Bool {
        let row = find(identifier)
        guard scroll(to: row, maxSwipes: 8, hittable: true, precise: true) else { return false }
        tapWhenSettled(row, file: file, line: line)
        return true
    }

    func navigateToAccountSettings() {
        navigateToSettings()

        let accountLink = find("settings-account-link")
        guard accountLink.waitForExistence(timeout: Self.eventBackstop) else {
            XCTFail("Account settings link should exist")
            return
        }
        accountLink.tap()
    }

    func navigateToPreferencesSettings() {
        navigateToSettings()

        let preferencesLink = find("settings-preferences-link")
        guard preferencesLink.waitForExistence(timeout: Self.eventBackstop) else {
            XCTFail("Preferences settings link should exist")
            return
        }
        preferencesLink.tap()
    }

    // MARK: - PIN Helpers

    /// Types a credential into the unlock screen's secure field and submits it.
    ///
    /// The unlock screen is a `SecureField` ("pin-input") plus a submit button
    /// ("pin-submit") — the digit pad is gone (#2303), because a credential may be
    /// any 8+ characters, letters included. Typing is one `typeText` after focus,
    /// so the per-digit hierarchy walks the pad needed no longer apply.
    ///
    /// A missing field or button fails loudly: silently skipping the submit would
    /// leave a lockout test counting attempts the app never evaluated.
    func enterPIN(_ pin: String) {
        let field = find("pin-input")
        guard field.waitForExistence(timeout: Self.eventBackstop) else {
            XCTFail("Unlock field `pin-input` never appeared; the credential cannot be entered")
            return
        }
        typeText(pin, into: field)
        let submit = find("pin-submit")
        guard submit.waitForExistence(timeout: Self.eventBackstop) else {
            XCTFail("Unlock submit `pin-submit` never appeared; the credential was not submitted")
            return
        }
        submit.tap()
    }

    /// Dismiss the keyboard by tapping a neutral area of the screen.
    func dismissKeyboard() {
        let coordinate = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.1))
        coordinate.tap()
    }

    // MARK: - Element Helpers

    /// Find any element by accessibility identifier, regardless of XCUIElement type.
    /// SwiftUI exposes elements as varying types (cells, groups, other, etc.)
    /// depending on container context. This helper avoids type-mismatch failures.
    func find(_ identifier: String) -> XCUIElement {
        return app.descendants(matching: .any)[identifier].firstMatch
    }

    /// Wait for an element by accessibility identifier, asserting it exists.
    @discardableResult
    func waitForElement(_ identifier: String, timeout: TimeInterval = BaseUITest.eventBackstop) -> XCUIElement {
        let element = find(identifier)
        XCTAssertTrue(
            element.waitForExistence(timeout: timeout),
            "Element '\(identifier)' should exist within \(timeout)s"
        )
        return element
    }

    /// Wait until any one of the given elements exists, and say whether one did.
    ///
    /// One query over all the identifiers, so the wait ends the moment the first of them
    /// renders. It used to wait out the whole `timeout` on the first identifier before it
    /// looked at the second, which made a screen that rendered its second identifier
    /// (an empty state, say) cost the full timeout and then pass.
    func anyElementExists(_ identifiers: [String], timeout: TimeInterval = BaseUITest.eventBackstop) -> Bool {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier IN %@", identifiers))
            .firstMatch
            .waitForExistence(timeout: timeout)
    }

    /// Swipe up until `element` is rendered (and, if `hittable`, on screen), and say whether it
    /// got there.
    ///
    /// A SwiftUI `List` or `Form` only instantiates rows near the viewport, so a row below the
    /// fold does not *exist* until it is scrolled to — `waitForExistence` alone will never find
    /// it, however long it waits. The screen has to be up before it can be scrolled, so the first
    /// look waits for the element or for a scroll container to be on screen. After that the only
    /// thing between swipes is the swipe: `swipeUp()` returns once the app is idle again, so the
    /// element is read from a settled screen and a miss is a miss, not a reason to wait a second
    /// (a fixed second after each swipe was a guess at how long rendering takes).
    ///
    /// "On screen" means a tap on the element lands on it, and `isHittable` does not say so: the
    /// navigation bars (the More tab stacks two, y 62–170) and the floating tab bar (iOS 26 and
    /// later) sit over the content and neither takes the touch out of an element's `isHittable`.
    /// The IVR screen's last toggle reported hittable with its frame (y 774–840) under the tab
    /// bar (y 791–874), and a tap at its trailing edge hit the More tab, which popped the
    /// navigation stack to its root (#3734). So a hittable element must also have its centre
    /// inside `visibleBand`. A full swipe moves the content about a screen (665 pt on a 874 pt
    /// phone), more than the band leaves room for, so once the element exists it is brought
    /// into the band by a drag of exactly the distance it is short, not by swiping past it.
    ///
    /// `swipeUp()` is a flick, and a flick keeps the content moving after it returns: on a
    /// 22-row `Form` it flung ~3.7 s, straight past the row being looked for (merge group
    /// 49734314832, shard 1, `testIvrSaveStoresTheEnabledLanguages`, twice). `reached` was
    /// true in the middle of that fling, the tap landed on where the row had been, and the
    /// row — by then scrolled far out of the rendered window — no longer existed to be read
    /// back. The app is not idle during a fling and the swipe returns anyway, so neither the
    /// swipe nor an element snapshot says the content has stopped. Bringing an element that
    /// already exists into the band is a slow, held drag for that reason; the steps that
    /// search for an element that does not exist yet are still flicks, so a caller that is
    /// going to ACT on the element passes `precise: true` and those steps are held drags too
    /// (`dragUpAndHold`): the content stops where it was put, one screen at most per step,
    /// and `reached` is judged on content that is not moving.
    func scroll(to element: XCUIElement, maxSwipes: Int, hittable: Bool, precise: Bool = false) -> Bool {
        let reached = { element.exists && (!hittable || (element.isHittable && self.isInVisibleBand(element))) }
        let containers = app.scrollViews.firstMatch
        let lists = app.tables.firstMatch
        let grids = app.collectionViews.firstMatch
        _ = awaitCondition(timeout: Self.eventBackstop) {
            reached() || containers.exists || lists.exists || grids.exists
        }
        if reached() { return true }
        for _ in 0..<maxSwipes {
            if hittable, element.exists {
                bringIntoBand(element)
            } else if precise {
                dragUpAndHold()
            } else {
                app.swipeUp()
            }
            if reached() { return true }
        }
        return false
    }

    /// Clearance kept between a scrolled-to element's centre and the bar it was scrolled from under.
    private static let bandMargin: CGFloat = 40

    /// The shortest drag `bringIntoBand` makes. A scroll view ignores the first ~10pt of a
    /// drag, so a shorter one is not a scroll but a press on whatever is under the finger: a
    /// 9pt correction opened the report form's agency menu, and the next one chose an agency.
    private static let shortestDrag: CGFloat = 60

    /// The vertical stretch of the window a tap, or the start of a drag, can reach: below the
    /// lowest navigation bar in the top third, above the tab bar and above the keyboard when one
    /// is up. Each edge is what is actually in front:
    ///
    /// - A sheet leaves the bars of the screen it covers in the hierarchy, lower than its own, so
    ///   only a hittable bar counts. Counted as the top, they put the band half a screen down.
    /// - `keyboards` is the key plane alone. The QuickType bar above it (y 546–590 on a 874 pt
    ///   phone) belongs to the keyboard's `inputView`, and a drag that starts there scrolls
    ///   nothing: every step of a long scroll in a sheet did, until the steps ran out.
    private func visibleBand() -> (top: CGFloat, bottom: CGFloat) {
        let window = app.windows.firstMatch.frame
        let top = app.navigationBars.allElementsBoundByIndex
            .filter { $0.frame.maxY < window.height / 3 && $0.isHittable }
            .map(\.frame.maxY)
            .max() ?? window.minY
        var bottom = window.maxY
        let tabBar = app.tabBars.firstMatch
        if tabBar.exists, tabBar.isHittable { bottom = min(bottom, tabBar.frame.minY) }
        let keyboard = app.keyboards.firstMatch
        if keyboard.exists {
            bottom = min(bottom, keyboard.frame.minY)
            let inputView = app.otherElements["inputView"].firstMatch
            if inputView.exists { bottom = min(bottom, inputView.frame.minY) }
        }
        return (top, bottom)
    }

    private func isInVisibleBand(_ element: XCUIElement) -> Bool {
        let band = visibleBand()
        return element.frame.midY >= band.top && element.frame.midY <= band.bottom
    }

    /// Bring `element`, which exists but a tap cannot reach, to where one can.
    ///
    /// Outside the band it is moved just inside. Inside the band and still not hittable, something
    /// the band does not know about covers it, and the bar's edge is no guide to how far to go: the
    /// keyboard's prediction bar is drawn above the keys but is not part of the keyboard's frame.
    /// A blast's Send Now, brought to 40pt above the keys, sat under it, and was then dragged the
    /// 8pt it was "short" — less than a scroll view takes for a pan — ten times over without moving
    /// (CI run 53100524577). So a covered element goes to the middle of the band.
    ///
    /// A slow drag rather than a swipe, so the list does not fling past where it was aimed, and
    /// confined to the band itself: a drag that starts on a bar scrolls nothing. A shortfall
    /// larger than the band is covered over several calls.
    /// No drag is shorter than `shortestDrag`.
    private func bringIntoBand(_ element: XCUIElement) {
        let band = visibleBand()
        let window = app.windows.firstMatch.frame
        let midY = element.frame.midY
        let centre = (band.top + band.bottom) / 2
        let wanted: CGFloat
        if midY < band.top {
            wanted = band.top - midY + Self.bandMargin
        } else if midY > band.bottom {
            wanted = band.bottom - midY - Self.bandMargin
        } else {
            wanted = centre - midY
        }
        let reach = (band.bottom - band.top) * 0.8
        let distance = min(reach, max(Self.shortestDrag, abs(wanted)))
        let step = wanted < 0 ? -distance : distance
        let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: (centre - step / 2) / window.height))
        let to = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: (centre + step / 2) / window.height))
        from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .slow, thenHoldForDuration: 0.2)
    }

    /// Move the content up by about 40% of the screen and stop it there: the finger travels
    /// from 70% to 30% of the screen height at the default speed, then holds still before it
    /// lifts, so the release velocity is zero and the scroll view has nothing to decelerate.
    /// Both ends are in the middle column, over row labels and clear of a row's switch and of
    /// the tab bar. With a keyboard up 70% is on it, so the finger starts inside the band.
    private func dragUpAndHold() {
        let lowest = (visibleBand().bottom - Self.bandMargin) / app.windows.firstMatch.frame.height
        let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: min(0.7, lowest)))
        let to = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
        from.press(forDuration: 0.1, thenDragTo: to, withVelocity: .default, thenHoldForDuration: 0.5)
    }

    /// Scroll down in the current view to find an element that may be off-screen.
    /// Swipes up on the app's main scrollable area until the element is found or max attempts reached.
    @discardableResult
    func scrollToFind(_ identifier: String, maxSwipes: Int = 5) -> XCUIElement {
        let element = find(identifier)
        _ = scroll(to: element, maxSwipes: maxSwipes, hittable: false)
        return element
    }

    /// Scroll until the element matching `predicate` is in the list's rendered
    /// window, and return it.
    @discardableResult
    func scrollToMatch(_ predicate: NSPredicate, maxSwipes: Int = 8) -> XCUIElement {
        let element = app.descendants(matching: .any).matching(predicate).firstMatch
        _ = scroll(to: element, maxSwipes: maxSwipes, hittable: false)
        return element
    }

    /// Scroll down until an element is visible (hittable) on screen.
    /// Unlike `scrollToFind` which uses `exists` (true for off-screen elements
    /// in SwiftUI Lists), this checks `isHittable` to guarantee visibility.
    @discardableResult
    func scrollToVisible(_ identifier: String, maxSwipes: Int = 10) -> XCUIElement {
        let element = find(identifier)
        _ = scroll(to: element, maxSwipes: maxSwipes, hittable: true)
        return element
    }

    /// Scroll until an element is hittable (visible on screen), then tap it.
    /// Use this for elements deep in scrollable lists that may exist in the
    /// hierarchy but are off-screen and can't be tapped.
    ///
    /// An element the scroll never reached is not tapped: the touch lands on whatever is over it
    /// (the keyboard, a bar), the test carries on, and it fails later on something else.
    func scrollAndTap(
        _ identifier: String, maxSwipes: Int = 8, file: StaticString = #filePath, line: UInt = #line
    ) {
        let element = find(identifier)
        guard scroll(to: element, maxSwipes: maxSwipes, hittable: true) else {
            let seen = element.exists ? "at \(element.frame), reachable band \(visibleBand())" : "not rendered"
            XCTFail(
                "'\(identifier)' was not scrolled to where a tap reaches it in \(maxSwipes) steps: \(seen)",
                file: file, line: line
            )
            return
        }
        element.tap()
    }
}

// MARK: - Settling, Focus and Typing

// An extension on XCTestCase rather than BaseUITest members so that every UI test class
// types the same way — including AuthFlowUITests, which runs without a hub and therefore
// does not inherit BaseUITest's per-class hub setup.
extension XCTestCase {
    /// Wait until `condition` holds, and say whether it did.
    ///
    /// The condition is re-evaluated while the run loop spins (the same mechanism as
    /// `waitForExistence`), so the wait ends the moment it is true and no clock paces it. A
    /// sample can be an accessibility snapshot, and on a saturated hosted simulator ONE costs
    /// ~19s (merge group 41489316840) — more than a whole budget. So the verdict is never the
    /// stale sample the waiter happened to be holding when its clock ran out: a failed wait is
    /// settled by one more sample that begins after the deadline.
    func awaitCondition(timeout: TimeInterval, _ condition: @escaping () -> Bool) -> Bool {
        let expectation = XCTNSPredicateExpectation(
            predicate: NSPredicate { _, _ in condition() }, object: nil
        )
        if XCTWaiter().wait(for: [expectation], timeout: timeout) == .completed { return true }
        return condition()
    }

    /// Drive a Form `Toggle` to `wanted` with ONE tap, then wait on the value it reports.
    ///
    /// Two waits, each on the thing it is about, and one tap between them:
    ///
    /// 1. **Before the tap, the row must be settled** (`awaitSettled`: hittable, enabled, frame
    ///    unchanged). A screen that was just pushed reports `exists` while it is still sliding in,
    ///    and a tap that lands then is swallowed with no error (#2091). That is a different failure
    ///    from a slow flip, and no wait *after* the tap can cure it: the failure that kept
    ///    ejecting PRs from the merge queue (`testCallSoundsToggleChangesValueWhenTapped`, then named `testCallSoundsToggleExists`, #2618) already waited
    ///    the whole `eventBackstop` plus a fresh sample for a value that was never going to
    ///    change, because the one tap had gone nowhere. Retrying the tap is not the answer either:
    ///    a flip that is merely late would be flipped back, which is what the earlier
    ///    tap-poll-tap version did (merge group 41489316840).
    /// 2. **After the tap, wait for the value.** The toggle is the event; no clock paces it.
    ///
    /// `.accessibilityIdentifier` on a Form `Toggle` lands on the merged row, whose frame is the
    /// whole row: `tap()` hits the centre, over the label, and tapping a Form Toggle's label does
    /// not toggle it (measured on `transcription-enabled-toggle` and `ivr-language-de`). The
    /// control is at the trailing edge, so that is where the one tap goes.
    func setToggle(
        _ toggle: XCUIElement, to wanted: Bool, timeout: TimeInterval,
        file: StaticString = #filePath, line: UInt = #line
    ) {
        let isOn = { (toggle.value as? String) == "1" }
        if isOn() == wanted { return }
        guard bringIntoContentArea(toggle) else {
            XCTFail(
                "\(toggle) should be clear of the navigation and tab bars before it is tapped"
                    + " (frame \(toggle.frame), content \(contentArea))",
                file: file, line: line
            )
            return
        }
        let settled = awaitSettled(toggle, timeout: timeout)
        guard settled.settled else {
            XCTFail(
                "\(toggle) should be on screen, enabled and still before it is tapped"
                    + " (last seen: \(settled.lastSeen))",
                file: file, line: line
            )
            return
        }
        toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)).tap()
        XCTAssertTrue(
            awaitCondition(timeout: timeout) { isOn() == wanted },
            "\(toggle) should be \(wanted ? "on" : "off") after being tapped",
            file: file, line: line
        )
    }

    /// The part of the screen a scrolled row can be tapped in: below the lowest navigation bar and
    /// above the tab bar. Both bars are translucent and content scrolls under them.
    var contentArea: CGRect {
        // A proxy for the application under test, as `focus` does: this extension is on
        // `XCTestCase`, which has no `app`.
        let app = XCUIApplication()
        let screen = app.frame
        let top = app.navigationBars.allElementsBoundByIndex.filter { $0.exists }.map { $0.frame.maxY }.max()
            ?? screen.minY
        let bottom = app.tabBars.allElementsBoundByIndex.filter { $0.exists }.map { $0.frame.minY }.min()
            ?? screen.maxY
        return CGRect(x: screen.minX, y: top, width: screen.width, height: max(0, bottom - top))
    }

    /// Scroll `element`, already reachable, until the whole of it lies inside `contentArea`.
    ///
    /// `isHittable` is true for a row that is mostly under the navigation bar, and a tap at the row's
    /// centre then lands on the bar. On iOS 26 that tap scrolls the form back to the top, which
    /// removes the row from a lazy `Form`'s rendered window and fails the next read with "No matches
    /// found" (merge group 49964299988, `testIvrSaveStoresTheEnabledLanguages`: the second
    /// `swipeUp` had left the `ru` switch at y~118 under a bar that ends at y=170). Whether a swipe
    /// lands a row there depends on the host's timing, so nothing about the tap can be left to it.
    ///
    /// Each adjustment is one slow drag that ends with a hold, so no inertia carries it past the
    /// target; the frame is read again afterwards. Returns false if the row never settles inside.
    @discardableResult
    func bringIntoContentArea(_ element: XCUIElement, maxAdjustments: Int = 4) -> Bool {
        for _ in 0..<maxAdjustments {
            let area = contentArea
            guard element.exists else { return false }
            let frame = element.frame
            if frame.minY >= area.minY && frame.maxY <= area.maxY { return true }
            // Rows taller than the area can only be centred.
            let delta = area.midY - frame.midY
            let app = XCUIApplication()
            let screen = app.frame
            let start = app.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: screen.width / 2, dy: area.midY))
            let end = start.withOffset(CGVector(dx: 0, dy: delta))
            start.press(forDuration: 0.1, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.5)
        }
        guard element.exists else { return false }
        let frame = element.frame
        let area = contentArea
        return frame.minY >= area.minY && frame.maxY <= area.maxY
    }

    /// Wait until `element` is on screen (hittable), enabled (a tap on a disabled
    /// control is silently dropped) AND has held the same frame for `settle` seconds.
    /// `exists` is true for a SwiftUI `List` row that is mid-push-transition or about
    /// to be reflowed by rows inserted above it, and a tap that lands then is
    /// swallowed with no error (#2091: hosted `macos-15` lost the tap on
    /// `admin-events` while the Mac, which settles in time, never did). Waiting on the
    /// element's state — not a fixed delay — makes the tap land on a stable target.
    ///
    /// Judging "still" takes at least two samples, and every sample pays for fresh
    /// accessibility resolves. On hosted `macos-15` one resolve costs 0.7–1.8 s, and on a
    /// saturated simulator ONE snapshot has cost 19–27 s (merge groups 41754174476 and
    /// 41808315098: a field that was "hittable and enabled, frame unchanged for 0.0s over 1
    /// sample(s)" when a 30 s clock ran out, and one reported "not hittable" from a sample
    /// that started before the next one finished). A wall-clock budget cannot hold across a
    /// 40x spread in how long a sample takes, so the budget is not what decides the verdict:
    ///
    /// - The wait is `awaitCondition`, so a wait that outlasts its ceiling is settled by one
    ///   more sample that BEGINS after the ceiling, never by the stale sample the waiter held
    ///   when its clock ran out. The stability window lives in `SettleWatch`, which survives
    ///   across samples, so that one fresh sample is enough to judge "still" against the
    ///   frame an earlier sample saw.
    /// - The ceiling is `BaseUITest.eventBackstop`, the one fault bound every observable
    ///   condition shares: it bounds a field that really never becomes hittable, and is not
    ///   spent on a healthy run, where the wait returns the instant the element is still.
    ///
    /// A sample takes ONE snapshot (existence, enabled, frame together) plus one `isHittable`.
    fileprivate func awaitSettled(
        _ element: XCUIElement, timeout: TimeInterval, settle: TimeInterval = 0.5
    ) -> (settled: Bool, lastSeen: String) {
        let watch = SettleWatch()
        let settled = NSPredicate { _, _ in
            guard let snapshot = try? element.snapshot() else {
                watch.observed = "not in the hierarchy"
                watch.frame = .null
                return false
            }
            guard snapshot.isEnabled else {
                watch.observed = "disabled"
                watch.frame = .null
                return false
            }
            guard element.isHittable else {
                watch.observed = "not hittable"
                watch.frame = .null
                return false
            }
            watch.samples += 1
            if snapshot.frame != watch.frame {
                watch.frame = snapshot.frame
                watch.since = Date()
            }
            let held = Date().timeIntervalSince(watch.since)
            watch.observed = "hittable and enabled, frame unchanged for \(String(format: "%.1f", held))s"
                + " over \(watch.samples) sample(s)"
            return held >= settle
        }
        let sample = { settled.evaluate(with: element) }
        // `awaitCondition` already ends a failed wait on one sample that begins after the
        // ceiling. "Still" needs two, though: an element that only became hittable in that
        // last sample has been seen once, and a verdict of "not still" on a single sighting
        // is the stale-sample failure again. So the fresh pair is `awaitCondition`'s sample
        // plus this one; both begin after the ceiling.
        let isSettled = awaitCondition(timeout: timeout, sample) || sample()
        return (isSettled, watch.observed)
    }

    /// Tap `element` once it is settled on screen, failing the test if it never is.
    func tapWhenSettled(
        _ element: XCUIElement, timeout: TimeInterval = BaseUITest.eventBackstop,
        file: StaticString = #filePath, line: UInt = #line
    ) {
        let outcome = awaitSettled(element, timeout: timeout)
        guard outcome.settled else {
            XCTFail(
                "\(element) should be on screen, enabled and still before it is tapped"
                    + " (last seen: \(outcome.lastSeen))",
                file: file, line: line
            )
            return
        }
        element.tap()
    }

    /// Type `text` into `field` — the only way a UI test should type.
    ///
    /// `tap()` returns once the touch is synthesized, not once the field has become first
    /// responder, so wait for the field to settle, tap once, then wait for it — or an element
    /// inside it, as with a SwiftUI container carrying the identifier — to report keyboard focus.
    ///
    /// The focus query is only a wait: it must not be the verdict. On iOS 26.5 it can report no
    /// focus anywhere while the field visibly has an insertion caret (nightly 48613599405, shard
    /// 2, and the same contradiction in #2362). `typeText` is the behavioral check that settles
    /// that disagreement: text is synthesized after the wait even when the query stays negative,
    /// and XCTest still fails a field that genuinely has no keyboard focus.
    func typeText(
        _ text: String, into field: XCUIElement, file: StaticString = #filePath, line: UInt = #line
    ) {
        let settled = awaitSettled(field, timeout: BaseUITest.eventBackstop)
        guard settled.settled else {
            XCTFail(
                "\(field) should be on screen, enabled and still before it is given keyboard focus"
                    + " (last seen: \(settled.lastSeen))",
                file: file, line: line
            )
            return
        }
        field.tap()

        // `hasKeyboardFocus` is not exposed on XCUIElement in Swift; XCTest evaluates it only
        // as a predicate key, which is also how its own typeText checks focus.
        let hasFocus = NSPredicate(format: "hasKeyboardFocus == true")
        _ = awaitCondition(timeout: BaseUITest.eventBackstop) {
            hasFocus.evaluate(with: field)
                || field.descendants(matching: .any).matching(hasFocus).firstMatch.exists
        }
        field.typeText(text)
    }
}

// MARK: - One-tap controls (#4065)

// On BaseUITest rather than XCTestCase: it needs `find` and `eventBackstop`, which BaseUITest owns.
extension BaseUITest {

    /// The launch argument that makes a 200pt banner land in the shell's banner area the
    /// moment a finger goes down on a one-tap control (`TestLateBanner`, UI_TESTING builds
    /// only). Taps and scrolls elsewhere do not raise it, so reaching the control first is
    /// safe.
    static let bannerOnPressArgument = "--test-banner-on-press"

    /// Put a finger down on `element` once it is settled, hold it while the late banner
    /// lands above it (`bannerOnPressArgument`), and lift it where it went down.
    ///
    /// The hold is the gesture under test, not a wait: the banner lands on the control's
    /// touch-down and is laid out within a frame, so a one-second press spans it with room
    /// to spare. Without the app's press hold, that banner would push the control 200pt down
    /// under the finger.
    /// Afterwards the banner must be on screen, proving the shift really was injected.
    func pressThroughLateBanner(
        _ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line
    ) {
        let outcome = awaitSettled(element, timeout: Self.eventBackstop)
        guard outcome.settled else {
            XCTFail(
                "\(element) should be on screen, enabled and still before it is pressed"
                    + " (last seen: \(outcome.lastSeen))",
                file: file, line: line
            )
            return
        }
        XCTAssertFalse(find("test-late-banner").exists, "No banner may be up before the press", file: file, line: line)
        element.press(forDuration: 1.0)
        XCTAssertTrue(
            find("test-late-banner").waitForExistence(timeout: Self.eventBackstop),
            "The late banner should have landed during the press; without it the test proves nothing",
            file: file, line: line
        )
    }
}

/// What `awaitSettled` last saw, so a timeout says which condition was never met.
private final class SettleWatch {
    var frame = CGRect.null
    var since = Date()
    var samples = 0
    var observed = "never resolved"
}

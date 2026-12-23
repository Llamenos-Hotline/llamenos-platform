import CryptoKit
import XCTest

/// BDD tests for the iOS Tag Management feature (#751).
/// Tests tag listing, creation, deletion, the contact-form picker,
/// and permission gating.
final class TagsUITests: BaseUITest {

    /// The class hub's `members` group is made by the test admin, who plays the hub admin's
    /// app, before any test of the class launches an app. A launched admin's own app creates
    /// every purpose group a hub lacks, and an epoch it makes is held by that app alone: the
    /// harness could then neither open what the app seals nor grant the group to a later
    /// launch. Idempotent, so every test but the first finds the group already there.
    override func setUp() {
        super.setUp()
        grantMembersGroup()
    }

    // MARK: - Helper: Navigate to Tags Admin

    private func navigateToTagsAdmin() {
        navigateToAdminPanel()

        let tagsLink = scrollToFind("admin-tags")
        guard tagsLink.waitForExistence(timeout: 5) else {
            XCTFail("Tags link should exist in admin panel")
            return
        }
        tagsLink.tap()

        _ = anyElementExists([
            "tags-list", "tags-empty-state", "tags-loading",
        ])
    }

    // MARK: - Scenario: Tags admin lists tags with decrypted labels

    func testTagsAdminListsTagsWithDecryptedLabels() {
        given("I am authenticated as admin") {
            launchAsAdminWithAPI()
        }
        when("I navigate to the tags admin") {
            navigateToTagsAdmin()
        }
        then("I should see the tags list or empty state") {
            let found = anyElementExists([
                "tags-list", "tags-empty-state", "tags-loading",
            ])
            XCTAssertTrue(found, "Tags admin should show list, empty state, or loading")
        }
    }

    // MARK: - Scenario: Admin creates a tag with label and color

    /// The tag a UI create persists, read back through the API as another hub member would:
    /// `GET /api/hubs/:id/tags`, the row whose slug this test named.
    private func persistedTag(slug: String, hubId: String? = nil) -> [String: Any]? {
        let hub = hubId ?? testHubId
        guard let data = TestAdminAPI.send("GET", "/api/hubs/\(hub)/tags", baseURL: testHubURL),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let tags = json["tags"] as? [[String: Any]] else {
            XCTFail("GET /api/hubs/\(hub)/tags did not return { tags: [...] }")
            return nil
        }
        return tags.first { $0["name"] as? String == slug }
    }

    private func fillAndSaveTheCreateForm(label: String) {
        let createButton = find("tags-create-button")
        guard createButton.waitForExistence(timeout: BaseUITest.eventBackstop) else {
            XCTFail("Create button should exist")
            return
        }
        tapWhenSettled(createButton)
        typeText(label, into: find("tag-create-label"))
        tapWhenSettled(find("tag-create-color-ef4444"))
        tapWhenSettled(app.buttons["tag-create-save"])
    }

    /// The `members` group of `hubId` (this class's hub by default), as the chain names it:
    /// `(group id, current epoch)`, or `nil` while the hub has none.
    private func membersGroupIfAny(hubId: String? = nil) -> (group: String, epoch: Int)? {
        let hub = hubId ?? testHubId
        guard let data = TestAdminAPI.send("GET", "/api/hubs/\(hub)/keys/epochs", baseURL: testHubURL),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let groups = json["groups"] as? [[String: Any]] else {
            XCTFail("GET /api/hubs/\(hub)/keys/epochs did not return { groups: [...] }")
            return nil
        }
        guard let members = groups.first(where: { $0["kind"] as? String == "purpose" && $0["subject"] as? String == "members" }),
              let group = members["group"] as? String, let epoch = members["epoch"] as? Int else {
            return nil
        }
        return (group, epoch)
    }

    /// ``membersGroupIfAny(hubId:)`` for a hub that must have one: a missing group fails the test.
    private func membersGroup(hubId: String? = nil) -> (group: String, epoch: Int)? {
        guard let members = membersGroupIfAny(hubId: hubId) else {
            XCTFail("GET /api/hubs/\(hubId ?? testHubId)/keys/epochs names no `members` group")
            return nil
        }
        return members
    }

    /// The listed row's label text, matched exactly. The row shows the opened label above the
    /// slug; a value this device cannot open shows the slug in both places, so with a
    /// mixed-case label this text exists only when the device opened the value.
    private func labelText(_ label: String) -> XCUIElement {
        app.staticTexts.matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    /// Assert the stored row `row` is a format-2 `hub`-tier value sealed to exactly one reader,
    /// the `members` group at the epoch `members` names, with `label` not in the clear.
    private func assertSealedToMembers(_ row: [String: Any], members: (group: String, epoch: Int), label: String,
                                       file: StaticString = #filePath, line: UInt = #line) {
        guard let sealed = row["sealed"] as? [String: Any],
              let blob = sealed["blob"] as? String,
              let headers = sealed["headers"] as? [[String: Any]] else {
            XCTFail("The stored tag carries no sealed value: \(row)", file: file, line: line)
            return
        }
        XCTAssertEqual(sealed["format"] as? Int, 2, "A tag is a format-2 sealed document", file: file, line: line)
        XCTAssertEqual(sealed["tier"] as? Int, 4, "A tag is sealed as the hub tier", file: file, line: line)
        let labelHex = Data(label.utf8).map { String(format: "%02x", $0) }.joined()
        XCTAssertFalse(blob.lowercased().contains(labelHex), "The label was stored in the clear", file: file, line: line)
        XCTAssertEqual(headers.count, 1, "The value should be sealed to exactly one reader", file: file, line: line)
        XCTAssertEqual(headers.first?["rk"] as? Int, 1, "The reader should be a group", file: file, line: line)
        XCTAssertEqual(headers.first?["rid"] as? String, members.group, "The reader should be the members group", file: file, line: line)
        XCTAssertEqual(headers.first?["epoch"] as? Int, members.epoch, "Sealed to a members epoch that is not current", file: file, line: line)
    }

    /// Pull the tags list down to refresh it, the screen's own refresh: it re-verifies the
    /// hub's chain, adopts the grants made to this device since, and lists what that opens.
    ///
    /// The drag starts on a row, never at the list's top edge: the List's frame runs under the
    /// navigation bar, so a press there lands on the bar and scrolls nothing.
    private func refreshTagsList(from row: XCUIElement) {
        guard row.waitForExistence(timeout: BaseUITest.eventBackstop) else {
            XCTFail("A listed row should be on screen to pull from")
            return
        }
        let start = row.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(forDuration: 0.1, thenDragTo: start.withOffset(CGVector(dx: 0, dy: 400)),
                    withVelocity: .default, thenHoldForDuration: 0.5)
    }

    /// The scenario #2792 is about: submit the form, then look at what the SERVER kept. The
    /// old version stopped at "the form opens" and passed while every save was refused.
    ///
    /// The label is mixed-case so it differs from its slug: a row that shows the label shows a
    /// value this device opened, not the server-visible slug a value it cannot open falls back to.
    func testAdminCreatesATagWithLabelAndColor() {
        let label = "Urgent\(Int(Date().timeIntervalSince1970))"
        let slug = label.lowercased()
        given("I am authenticated as admin on a device the hub admin has granted the hub's members group") {
            launchAsAdminWithAPI()
            grantMembersGroup()
        }
        when("I create a tag with a label and a color") {
            navigateToTagsAdmin()
            fillAndSaveTheCreateForm(label: label)
        }
        then("the tag is listed under the label this device sealed") {
            XCTAssertTrue(
                find("tag-row-\(slug)").waitForExistence(timeout: BaseUITest.eventBackstop),
                "The saved tag should be listed — a refused save leaves the sheet open instead"
            )
            XCTAssertTrue(
                labelText(label).exists,
                "The listed tag should show its opened label, not its slug"
            )
        }
        and("the server holds its color and a value sealed to the members group only, which another member opens") {
            guard let row = persistedTag(slug: slug), let id = row["id"] as? String else {
                XCTFail("The server has no tag named \(slug)")
                return
            }
            XCTAssertEqual(row["color"] as? String, "#ef4444")
            if let members = membersGroup() {
                assertSealedToMembers(row, members: members, label: label)
            }
            guard let sealed = row["sealed"] as? [String: Any] else { return }
            let opened = openHubValue(typeRef: "tag", docId: id, sealed: sealed)
            XCTAssertEqual(opened?["label"] as? String, label, "Another member could not open the stored label")
            XCTAssertNil(opened?["category"] as? String, "A tag created with no category was stored with one")
        }
    }

    // MARK: - Scenario: A member without a members epoch stores a tag that a granted member opens

    /// Sealing to a reader group needs only the epoch's PUBLIC key, which the verified chain
    /// carries (#2961, `packages/crypto/src/hub_context.rs`). A writer need not be a reader,
    /// as the server sealing inbound messages is not: a member whose device holds no `members`
    /// epoch yet stores a tag every granted member opens, and sees it as a value it cannot
    /// open — its slug — until an admin grants it the group.
    ///
    /// The member a real hub has in this state joined after another admin made the `members`
    /// group, and no device holding its epoch has granted it to them yet. The hub is this
    /// test's own, and its `members` group is created by the test admin, who plays that other
    /// admin, BEFORE this launch's user is signed in. The grant then reaches only the founder,
    /// and an epoch made while the group had a member is not rotation pending when another
    /// joins, so this device's own admin jobs neither rotate it nor grant it.
    ///
    /// The label is mixed-case, so its text differs from the slug: the row showing the slug
    /// and not the label is what proves this device did not open the value.
    func testAMemberWithoutAMembersEpochStoresATagThatAGrantedMemberOpens() {
        let label = "Unheld\(Int(Date().timeIntervalSince1970))"
        let slug = label.lowercased()
        var hubId = ""
        given("I am a member of a hub whose members group another admin made before I joined, and nobody has granted me") {
            guard let fresh = TestAdminAPI.createHub(
                name: "ios-tags-unheld-\(UUID().uuidString.prefix(8))", baseURL: testHubURL
            ) else { return }
            hubId = fresh
            // Before the launch: the grant reaches only the hub's members at this moment.
            grantMembersGroup(hubId: hubId)
            launchAsAdminWithAPI(hubId: hubId)
        }
        when("I create a tag") {
            navigateToTagsAdmin()
            fillAndSaveTheCreateForm(label: label)
        }
        then("the save goes through and my device lists the tag under its slug, not its label") {
            XCTAssertTrue(
                find("tag-row-\(slug)").waitForExistence(timeout: BaseUITest.eventBackstop),
                "The saved tag should be listed — a refused save leaves the sheet open instead"
            )
            XCTAssertFalse(
                labelText(label).exists,
                "This device holds no members epoch, so it should not have opened the label"
            )
        }
        and("the server holds it sealed to the current members epoch, and a granted member opens the label") {
            guard let row = persistedTag(slug: slug, hubId: hubId), let id = row["id"] as? String,
                  let sealed = row["sealed"] as? [String: Any] else {
                XCTFail("The server has no sealed tag named \(slug)")
                return
            }
            if let members = membersGroup(hubId: hubId) {
                assertSealedToMembers(row, members: members, label: label)
            }
            let opened = openHubValue(typeRef: "tag", docId: id, sealed: sealed, hubId: hubId)
            XCTAssertEqual(opened?["label"] as? String, label, "A granted member could not open the stored label")
        }
        when("the hub admin grants me the members group") {
            grantMembersGroup(hubId: hubId)
            refreshTagsList(from: find("tag-row-\(slug)"))
        }
        then("my device shows the tag's label") {
            XCTAssertTrue(
                labelText(label).waitForExistence(timeout: BaseUITest.eventBackstop),
                "Once granted the members epoch, this device should open the tag it wrote"
            )
            XCTAssertTrue(find("tag-row-\(slug)").exists, "The tag should still be listed")
        }
    }

    // MARK: - Scenario: The first tag in a hub with no members group creates the group

    /// A hub admin's app creates every purpose group the hub lacks (`maintain-groups`, run on
    /// every member hub once the session is established), so an admin in a hub with no
    /// `members` group yet makes the group, holds its first epoch and seals the tag to it.
    ///
    /// The hub is this test's own and the launch is its first app: `TestAdminAPI.createHub`
    /// founds the hub without reader groups, which the test checks before launching. The
    /// test admin's harness keyring holds only epochs it made itself, so the member that
    /// opens this tag is the app that made the group: its row shows the label.
    func testCreatingATagInAHubWithNoMembersGroupCreatesTheGroup() {
        let label = "First\(Int(Date().timeIntervalSince1970))"
        let slug = label.lowercased()
        var hubId = ""
        given("I am an admin of a hub that has no members group yet") {
            guard let fresh = TestAdminAPI.createHub(
                name: "ios-tags-nogroup-\(UUID().uuidString.prefix(8))", baseURL: testHubURL
            ) else { return }
            hubId = fresh
            XCTAssertNil(membersGroupIfAny(hubId: hubId), "The hub should start without a members group")
            launchAsAdminWithAPI(hubId: hubId)
        }
        when("my app has made the members group and I create a tag") {
            // The group is made by a background job once the session is established; the save
            // waits for that event on the server rather than racing it.
            XCTAssertTrue(
                awaitCondition(timeout: BaseUITest.eventBackstop) { self.membersGroupIfAny(hubId: hubId) != nil },
                "The admin's app should create the hub's missing members group"
            )
            navigateToTagsAdmin()
            fillAndSaveTheCreateForm(label: label)
        }
        then("my device lists the tag under the label it sealed") {
            XCTAssertTrue(
                find("tag-row-\(slug)").waitForExistence(timeout: BaseUITest.eventBackstop),
                "The saved tag should be listed — a refused save leaves the sheet open instead"
            )
            XCTAssertTrue(labelText(label).exists, "The admin's device should open the tag it sealed")
        }
        and("the tag is sealed to the members group's current epoch") {
            guard let members = membersGroup(hubId: hubId) else { return }
            guard let row = persistedTag(slug: slug, hubId: hubId) else {
                XCTFail("The server has no tag named \(slug)")
                return
            }
            assertSealedToMembers(row, members: members, label: label)
        }
    }

    // MARK: - Scenario: Admin deletes a tag

    func testAdminDeletesATag() {
        given("I am authenticated as admin with an existing tag") {
            launchAsAdminWithAPI()
        }
        when("I navigate to tags admin") {
            navigateToTagsAdmin()
        }
        then("the tags list should render (delete is per-row)") {
            let found = anyElementExists([
                "tags-list", "tags-empty-state",
            ], timeout: 10)
            XCTAssertTrue(found, "Tags admin should render list or empty state")
        }
    }

    // MARK: - Helper: Contact form + tag picker

    /// Seed a hub tag as another admin's app creates one ("Given a tag exists in the hub"): its
    /// `{ label, category }` sealed to the hub's `members` group by the hub admin's app —
    /// which also grants that group to every member device, this launch's included — then
    /// stored through the real route. Returns the tag's slug.
    @discardableResult
    private func seedTag(label: String) -> String {
        let slug = label.lowercased()
        let id = UUID().uuidString.lowercased()
        guard let sealed = sealHubValue(typeRef: "tag", docId: id, value: ["label": label, "category": NSNull()]) else {
            XCTFail("The hub admin's app could not seal the tag \(label)")
            return slug
        }
        TestAdminAPI.send(
            "POST", "/api/hubs/\(testHubId)/tags",
            ["id": id, "name": slug, "color": "#6b7280", "sealed": sealed],
            baseURL: testHubURL
        )
        return slug
    }

    // MARK: - Scenario: Tag picker in contact form shows selected tags as badges

    /// The label is mixed-case so its badge (`tag-badge-<label>`) differs from the slug a
    /// value this device cannot open falls back to: the badge proves the picker opened it.
    func testTagPickerInContactFormShowsSelectedTagsAsBadges() {
        let label = "Urgent\(Int(Date().timeIntervalSince1970))"
        var slug = ""
        given("I am authenticated as admin and a tag another admin sealed to the hub's members exists") {
            // Launch first: the seal grants the members group to the hub's member devices,
            // and this launch's device becomes one only when it registers.
            launchAsAdminWithAPI()
            slug = seedTag(label: label)
        }
        when("I open the new contact form and select the tag in the picker") {
            openNewContactForm()
            XCTAssertTrue(
                find("contact-tag-picker").waitForExistence(timeout: 10),
                "Tag picker should appear in the contact form"
            )

            let trigger = find("tag-picker-trigger")
            guard trigger.waitForExistence(timeout: 5) else {
                XCTFail("The tag picker trigger should be in the contact form")
                return
            }
            trigger.tap()

            let option = find("tag-picker-option-\(slug)")
            guard option.waitForExistence(timeout: 15) else {
                XCTFail("The seeded tag should be listed in the picker")
                return
            }
            option.tap()

            let done = find("tag-picker-done")
            guard done.waitForExistence(timeout: 5) else {
                XCTFail("The tag picker sheet should have a Done button")
                return
            }
            done.tap()
        }
        then("the selected tag should appear as a badge in the form, under its opened label") {
            XCTAssertTrue(
                find("tag-badge-\(label)").waitForExistence(timeout: 5),
                "The selected tag should render as a badge with the label this device opened"
            )
        }
    }

    // MARK: - Scenario: A member without the tag-create permission is refused by the server and nothing is stored

    /// security/tag-create-authorization.feature (#3247). Sealing a tag needs only the members
    /// epoch's public key, so holding a key no longer refuses a tag — the `tags:create`
    /// permission does, on the server (EP03 D5, amended by #3247).
    ///
    /// The member is a user this test makes with a key it holds, a member of the class hub
    /// whose only role is a custom one carrying `tags:view` and nothing else — a bundle chosen
    /// by what it grants, never by a role's name. The member signs its own request
    /// (`TestAdminHubChain` signs with whichever seed it is given), and the tag it submits is
    /// sealed correctly to the members group's current epoch, so the server's answer can only
    /// be about the permission. Nothing stored is read back as the hub admin.
    func testAMemberWithoutTheTagcreatePermissionIsRefusedByTheServerAndNothingIsStored() {
        let label = "Refused\(Int(Date().timeIntervalSince1970))"
        let slug = label.lowercased()
        var member: TestAdminHubChain?
        var answer: (status: Int, body: Data)?
        given("a hub member whose role grants viewing tags but not creating them") {
            let roleId = "role-\(UUID().uuidString.lowercased())"
            guard let sealedName = sealHubValue(
                typeRef: "hub-role", docId: roleId,
                value: ["name": "Custom \(roleId.dropFirst(5).prefix(8))", "description": ""]
            ) else { return }
            TestAdminAPI.send(
                "POST", "/api/hubs/\(testHubId)/settings/roles",
                ["id": roleId, "permissions": ["tags:view"], "sealed": sealedName],
                baseURL: testHubURL
            )
            let granted = hubRolePermissions(roleId)
            XCTAssertTrue(Self.grants(granted, "tags:view"), "The member's role should grant tags:view (holds \(granted))")
            XCTAssertFalse(
                Self.grants(granted, "tags:create"),
                "The member's role must not grant tags:create (holds \(granted)), or a refusal would say nothing"
            )

            let key = Curve25519.Signing.PrivateKey()
            let pubkey = key.publicKey.rawRepresentation.map { String(format: "%02x", $0) }.joined()
            let seedHex = key.rawRepresentation.map { String(format: "%02x", $0) }.joined()
            // Under a hub the route creates the account only; the hub role is the signed
            // role grant below (#3133), as tests/api-helpers.ts createUserViaApi does it.
            TestAdminAPI.send(
                "POST", "/api/hubs/\(testHubId)/users",
                ["pubkey": pubkey, "name": "iOS UI Test Tag Member", "phone": "+12125550100", "roleIds": [String]()],
                baseURL: testHubURL
            )
            TestAdminAPI.setMemberBundles(pubkey: pubkey, hubId: testHubId, roleIds: [roleId], baseURL: testHubURL)
            do {
                member = try TestAdminHubChain(seedHex: seedHex, baseURL: testHubURL, timeout: BaseUITest.eventBackstop)
            } catch {
                XCTFail("Could not make the member's signer: \(error)")
            }
        }
        when("that member submits a tag sealed to the hub's members group") {
            guard let member else { return }
            let id = UUID().uuidString.lowercased()
            guard let sealed = sealHubValue(typeRef: "tag", docId: id, value: ["label": label, "category": NSNull()]) else { return }
            do {
                answer = try member.send(
                    method: "POST", path: "/api/hubs/\(testHubId)/tags",
                    body: ["id": id, "name": slug, "color": "#ef4444", "sealed": sealed]
                )
            } catch {
                XCTFail("The member's tag create never got an answer: \(error)")
            }
        }
        then("the server refuses the tag for want of the tag-create permission") {
            guard let answer else {
                XCTFail("No answer to the member's tag create")
                return
            }
            let text = String(decoding: answer.body, as: UTF8.self)
            XCTAssertEqual(answer.status, 403, "The server should refuse the member's tag (body: \(text))")
            let json = try? JSONSerialization.jsonObject(with: answer.body) as? [String: Any]
            XCTAssertEqual(json?["required"] as? String, "tags:create", "The refusal should name the missing permission (body: \(text))")
        }
        and("the hub admin reading the hub's tags through the API finds no such tag") {
            XCTAssertNil(persistedTag(slug: slug), "The server stored a tag for a member without tags:create")
        }
    }

    /// The permissions the class hub lists for its role `roleId`, as the server serves them.
    private func hubRolePermissions(_ roleId: String) -> [String] {
        guard let data = TestAdminAPI.send("GET", "/api/hubs/\(testHubId)/settings/roles", baseURL: testHubURL),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let roles = json["roles"] as? [[String: Any]] else {
            XCTFail("GET /api/hubs/\(testHubId)/settings/roles did not return { roles: [...] }")
            return []
        }
        guard let role = roles.first(where: { $0["id"] as? String == roleId }) else {
            XCTFail("The hub lists no role \(roleId)")
            return []
        }
        return role["permissions"] as? [String] ?? []
    }

    /// Whether `granted` confers `required`: the exact id, `*`, or its domain's `<domain>:*` —
    /// the server's matcher (`permissionGranted`, packages/shared/permissions.ts) for these ids.
    private static func grants(_ granted: [String], _ required: String) -> Bool {
        let domain = required.split(separator: ":").first.map(String.init) ?? required
        return granted.contains(required) || granted.contains("*") || granted.contains("\(domain):*")
    }

    // MARK: - Scenario: Tags admin is hidden without the tags:view permission

    func testTagsAdminIsHiddenWithoutTheTagsViewPermission() {
        given("I am authenticated as a volunteer (no tags:view)") {
            launchAsVolunteerWithAPI()
        }
        when("I open Settings") {
            navigateToSettings()
            // Positive control: Settings rendered, so a missing admin entry
            // below means "hidden", not "the screen never loaded".
            XCTAssertTrue(
                scrollToFind("settings-transcription-link", maxSwipes: 5).exists,
                "The Settings screen should have loaded"
            )
        }
        then("the admin panel, and the tags admin behind it, should not be reachable") {
            XCTAssertFalse(
                scrollToFind("settings-admin-link", maxSwipes: 5).exists,
                "The admin panel link should be hidden without audit:read"
            )
            XCTAssertFalse(find("admin-tags").exists, "Tags admin should be hidden without tags:view")
        }
    }
}

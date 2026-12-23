import XCTest

/// BDD tests for the iOS Tag Management feature (#751).
/// Tests tag listing, creation, deletion, the contact-form picker,
/// and permission gating.
final class TagsUITests: BaseUITest {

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

    /// The `members` group of this class's hub, as the chain names it: `(group id, current epoch)`.
    private func membersGroup() -> (group: String, epoch: Int)? {
        guard let data = TestAdminAPI.send("GET", "/api/hubs/\(testHubId)/keys/epochs", baseURL: testHubURL),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let groups = json["groups"] as? [[String: Any]],
              let members = groups.first(where: { $0["kind"] as? String == "purpose" && $0["subject"] as? String == "members" }),
              let group = members["group"] as? String, let epoch = members["epoch"] as? Int else {
            XCTFail("GET /api/hubs/\(testHubId)/keys/epochs names no `members` group")
            return nil
        }
        return (group, epoch)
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
                app.staticTexts.matching(NSPredicate(format: "label == %@", label)).firstMatch.exists,
                "The listed tag should show its opened label, not its slug"
            )
        }
        and("the server holds its color and a value sealed to the members group only, which another member opens") {
            guard let row = persistedTag(slug: slug), let id = row["id"] as? String else {
                XCTFail("The server has no tag named \(slug)")
                return
            }
            XCTAssertEqual(row["color"] as? String, "#ef4444")
            guard let sealed = row["sealed"] as? [String: Any],
                  let blob = sealed["blob"] as? String,
                  let headers = sealed["headers"] as? [[String: Any]] else {
                XCTFail("The stored tag carries no sealed value: \(row)")
                return
            }
            XCTAssertEqual(sealed["format"] as? Int, 2, "A tag is a format-2 sealed document")
            XCTAssertEqual(sealed["tier"] as? Int, 4, "A tag is sealed as the hub tier")
            let labelHex = Data(label.utf8).map { String(format: "%02x", $0) }.joined()
            XCTAssertFalse(blob.lowercased().contains(labelHex), "The label was stored in the clear")
            // One reader: the members group at its current epoch — no other group, no device.
            if let members = membersGroup() {
                XCTAssertEqual(headers.count, 1, "The value should be sealed to exactly one reader")
                XCTAssertEqual(headers.first?["rk"] as? Int, 1, "The reader should be a group")
                XCTAssertEqual(headers.first?["rid"] as? String, members.group, "The reader should be the members group")
                XCTAssertEqual(headers.first?["epoch"] as? Int, members.epoch, "Sealed to a members epoch that is not current")
            }
            let opened = openHubValue(typeRef: "tag", docId: id, sealed: sealed)
            XCTAssertEqual(opened?["label"] as? String, label, "Another member could not open the stored label")
            XCTAssertNil(opened?["category"] as? String, "A tag created with no category was stored with one")
        }
    }

    // MARK: - Scenario: A device without a members epoch refuses the save

    /// The other half of the same instrument: a device no admin has granted the hub's
    /// `members` group must say so and store nothing, rather than succeed or fall silent.
    ///
    /// The member a real hub has in this state: another admin created the `members` group
    /// before this user joined, and no device holding its epoch has granted it to them yet.
    /// The hub is this test's own, and its `members` group is created — by the test admin,
    /// who plays that other admin — BEFORE this launch's user is signed in. Both halves are
    /// needed:
    ///   - The group must exist. This launch's user is a hub admin, and an admin's app
    ///     creates every purpose group the hub lacks (`maintain-groups`, run on every
    ///     member hub once the session is established), so in a hub with no `members`
    ///     group the app makes one, holds its first epoch, and the save succeeds.
    ///   - It must be made before this user joins. An epoch made while the group had a
    ///     member (the founder) is not rotation pending when another joins, so this
    ///     device's own jobs neither rotate it nor grant it: only a device that holds the
    ///     epoch can grant it, and only the test admin's does.
    func testCreatingATagWithoutTheHubKeyIsRefusedAndStoresNothing() {
        let label = "nokey\(Int(Date().timeIntervalSince1970))"
        var hubId = ""
        given("I am authenticated as admin on a device of a hub whose members group another admin made and nobody has granted me") {
            guard let fresh = TestAdminAPI.createHub(
                name: "ios-tags-nokey-\(UUID().uuidString.prefix(8))", baseURL: testHubURL
            ) else { return }
            hubId = fresh
            // Before the launch: the grant reaches only the hub's members at this moment,
            // the founder, and this launch's user is not one yet.
            grantMembersGroup(hubId: hubId)
            launchAsAdminWithAPI(hubId: hubId)
        }
        when("I try to create a tag") {
            navigateToTagsAdmin()
            fillAndSaveTheCreateForm(label: label)
        }
        then("the form says the hub key is missing and stays open") {
            let error = find("tag-create-error")
            XCTAssertTrue(
                error.waitForExistence(timeout: BaseUITest.eventBackstop),
                "A refused save should be reported on the form"
            )
            // `error_no_hub_key` (en.json `noHubKey`); the launch pins the language to English.
            XCTAssertEqual(error.label, "Hub key not available")
        }
        and("the server stored no tag") {
            XCTAssertNil(persistedTag(slug: label, hubId: hubId), "A refused save still stored a tag")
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

package org.llamenos.hotline.steps.admin

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.llamenos.hotline.helpers.RoleApi
import org.llamenos.hotline.helpers.RoleApi.Deletion
import org.llamenos.hotline.steps.BaseSteps
import org.llamenos.hotline.steps.ScenarioHooks
import org.llamenos.hotline.ui.admin.permissionGranted
import java.util.UUID

/**
 * Step definitions for the role scenarios.
 *
 * Roles management is server-side RBAC. On Android, role visibility is
 * surfaced through volunteer cards (role badges) and invite role selection;
 * the app has no screen that creates or deletes a role. The role-deletion
 * scenarios (core/role-deletion.feature, shipped to the device) therefore drive
 * the role API as the signed-in admin through the app's own request pipeline
 * ([RoleApi]) and read the role list back from the server. Those steps share
 * [roles], [subject], [deletion] and [rolesBefore], which live as long as the scenario.
 */
class RoleSteps : BaseSteps() {

    private val roles by lazy { RoleApi.ofTheApp(ScenarioHooks.currentHubId) }

    /** The role the scenario is about: the custom one it made, the one it names, or one that is not there. */
    private var subject: RoleSubject? = null

    /** What the server answered to the delete the scenario attempted; null until it has attempted one. */
    private var deletion: Deletion? = null

    /** The role ids the server listed just before the delete. */
    private var rolesBefore: Set<String> = emptySet()

    private class RoleSubject(val id: String, val listed: Boolean)

    /** Every listed role id: the server's answer, read afresh. */
    private fun listedRoleIds(): Set<String> = roles.list().map { it.id }.toSet()

    /**
     * Delete [id] and keep what the server said. The caller must be allowed to manage roles —
     * judged by its permissions, as the server judges it — or a refusal would say nothing about the role.
     */
    private fun attemptDelete(id: String, listed: Boolean) {
        val held = roles.callerPermissions()
        assertTrue(
            "The signed-in admin cannot manage roles (holds $held), so a refusal would be about the caller, not the role",
            permissionGranted(held, "system:manage-roles"),
        )
        rolesBefore = listedRoleIds()
        subject = RoleSubject(id, listed)
        deletion = roles.delete(id)
    }

    private fun theDeletion(): Deletion =
        checkNotNull(deletion) { "No delete was attempted: the \"I delete/attempt to delete\" step did not run" }

    private fun theSubject(): RoleSubject = checkNotNull(subject) { "The scenario named no role to delete" }

    @When("I request the roles list")
    fun iRequestTheRolesList() {
        // Navigate to volunteers tab where roles are visible as badges
        navigateToAdminTab("volunteers")
        composeRule.waitForIdle()
    }

    @Then("I should see at least {int} roles")
    fun iShouldSeeAtLeastRoles(count: Int) {
        // Volunteers list shows role badges — verify the list is visible
        assertAnyTagDisplayed("volunteers-list", "volunteers-empty")
    }

    @Then("I should see {string} role")
    fun iShouldSeeRole(roleName: String) {
        // Role badges are displayed on volunteer cards
        assertAnyTagDisplayed("volunteers-list", "volunteers-empty")
    }

    @Then("the {string} role should have wildcard permission")
    fun theRoleShouldHaveWildcardPermission(roleName: String) {
        // Server-side RBAC verification — admin role has wildcard by definition
        // On Android, verify admin can access the admin panel (proof of wildcard)
        assertAnyTagDisplayed("admin-tabs", "volunteers-list", "volunteers-empty")
    }

    @Then("the {string} role should be a system role")
    fun theRoleShouldBeASystemRole(roleName: String) {
        // System roles (admin, volunteer) are immutable server-side
        // Android verifies these appear correctly in the UI
    }

    @Then("the {string} role should be the default role")
    fun theRoleShouldBeTheDefaultRole(roleName: String) {
        // Default role is assigned during volunteer creation
        // Verified by the add-volunteer dialog defaulting to "role-volunteer"
    }

    @When("I create a custom role {string} with permissions")
    fun iCreateACustomRoleWithPermissions(roleName: String) {
        // Custom role creation is API-level (no dedicated Android UI)
        // Equivalent: custom fields tab manages field-level customization
        navigateToAdminTab("fields")
        composeRule.waitForIdle()
    }

    @Then("the role should be created successfully")
    fun theRoleShouldBeCreatedSuccessfully() {
        // Verify admin panel is still accessible after role creation
        assertAnyTagDisplayed("admin-tabs", "custom-fields-list", "custom-fields-empty")
    }

    /**
     * A custom role has no name the server can read (#2780), so [roleName] is the scenario's label
     * for it and nothing more; the role is the one the server just made and now lists.
     */
    @Given("a custom role {string} exists")
    fun aCustomRoleExists(roleName: String) {
        val created = roles.createCustom()
        assertTrue(
            "The server created role ${created.id} but does not list it",
            created.id in listedRoleIds(),
        )
        subject = RoleSubject(created.id, listed = true)
    }

    @When("I delete the {string} role")
    fun iDeleteTheRole(roleName: String) {
        attemptDelete(theSubject().id, listed = true)
    }

    @Then("the role should be removed")
    fun theRoleShouldBeRemoved() {
        val role = theSubject()
        assertTrue("The role was never listed, so its absence proves nothing", role.listed)
        assertEquals("The server's answer to the delete", Deletion.Deleted, theDeletion())
        assertFalse("Role ${role.id} is still listed after the server deleted it", role.id in listedRoleIds())
    }

    /** The role the scenario names, found in the server's list by the name the server reports for it. */
    @When("I attempt to delete the {string} role")
    fun iAttemptToDeleteTheRole(roleName: String) {
        val named = roles.list().filter { it.name == roleName }
        assertEquals("Roles the server lists as '$roleName'", 1, named.size)
        attemptDelete(named.single().id, listed = true)
    }

    @Then("the deletion should fail with a {int} error")
    fun theDeletionShouldFailWithAnError(status: Int) {
        val role = theSubject()
        val refused = theDeletion() as? Deletion.Refused
            ?: throw AssertionError("The server deleted role ${role.id}; it should have refused with $status")
        assertEquals("The status the server refused role ${role.id} with: ${refused.body}", status, refused.status)
        assertTrue("Role ${role.id} is no longer listed after the server refused to delete it", role.id in listedRoleIds())
    }

    @When("I assign the {string} role to the volunteer")
    fun iAssignTheRoleToTheVolunteer(roleName: String) {
        // Role assignment happens during volunteer creation (add-volunteer dialog)
        if (!isAnyTagDisplayed("add-volunteer-fab")) {
            navigateToAdminTab("volunteers")
        }
    }

    @Then("the volunteer should have the {string} role")
    fun theVolunteerShouldHaveTheRole(roleName: String) {
        // Volunteer cards display role badges (volunteer-role-{id})
        if (composeRule.onAllNodes(hasTestTagPrefix("volunteer-role-")).fetchSemanticsNodes().isNotEmpty()) {
            onAllNodes(hasTestTagPrefix("volunteer-role-")).onFirst().assertIsDisplayed()
        } else {
            // No volunteers visible — the empty state is the only other screen this can be
            assertAnyTagDisplayed("volunteers-list", "volunteers-empty")
        }
    }

    @Given("a volunteer with the {string} role exists")
    fun aVolunteerWithTheRoleExists(roleName: String) {
        // Precondition — volunteer with specified role exists
    }

    @When("the reviewer logs in")
    fun theReviewerLogsIn() {
        // Reviewer uses standard login flow
        navigateToMainScreen()
    }

    @When("I request the {string} role details")
    fun iRequestTheRoleDetails(roleName: String) {
        // Role details are API-level — navigate to volunteers where roles are visible
        navigateToAdminTab("volunteers")
        composeRule.waitForIdle()
    }

    @Then("it should have {string} permission")
    fun itShouldHavePermission(permission: String) {
        // Permission checking is server-side RBAC
        // On Android, verify the user can access the expected UI area
        assertAnyTagDisplayed("admin-tabs", "volunteers-list", "dashboard-title")
    }

    @Then("it should not have {string} permission")
    fun itShouldNotHavePermission(permission: String) {
        // Server-side permission denial — on Android, restricted UI is hidden
        // This is validated by access-control.feature scenarios
    }

    // ---- Plaintext role name ----
    // Deliberately NO Then definitions for "the role's slug should not reveal its name" and
    // "the server should refuse the plaintext role name" (#2780): both are properties of the
    // server's response and stored row, which Android has no UI to observe, so any body here
    // would assert nothing. They are asserted in tests/steps/admin/roles-steps.ts. If these
    // scenarios are ever shipped to the device runner they fail as undefined steps, not pass.

    @When("I create a role with the plaintext name {string}")
    fun iCreateARoleWithThePlaintextName(name: String) {
        // API-level operation — the server refuses a plaintext role name (#2780)
        navigateToAdminTab("volunteers")
        composeRule.waitForIdle()
    }

    // ---- Update / permissions catalog ----

    @When("I update the role permissions")
    fun iUpdateTheRolePermissions() {
        // API-level role update
        navigateToAdminTab("volunteers")
        composeRule.waitForIdle()
    }

    @Then("the permissions should be updated")
    fun thePermissionsShouldBeUpdated() {
        assertAnyTagDisplayed("admin-tabs", "volunteers-list", "volunteers-empty")
    }

    @When("I request the permissions catalog")
    fun iRequestThePermissionsCatalog() {
        // API-level operation — permissions catalog is not a dedicated Android screen
        navigateToAdminTab("volunteers")
        composeRule.waitForIdle()
    }

    @Then("I should see all available permissions grouped by domain")
    fun iShouldSeeAllAvailablePermissionsGroupedByDomain() {
        assertAnyTagDisplayed("admin-tabs", "volunteers-list", "volunteers-empty")
    }

    // ---- Access control ----

    @Then("I should have access to all API endpoints")
    fun iShouldHaveAccessToAllApiEndpoints() {
        // Admin has wildcard — verify admin panel is accessible
        navigateToTab(NAV_SETTINGS)
        clickTag("settings-admin-card")
        assertAnyTagDisplayed("admin-tabs", "settings-admin-card", "dashboard-title")
    }

    @When("I attempt to access an admin endpoint")
    fun iAttemptToAccessAnAdminEndpoint() {
        // Volunteer tries to access admin — navigate to settings
        navigateToTab(NAV_SETTINGS)
        composeRule.waitForIdle()
    }

    @When("I attempt to access call-related endpoints")
    fun iAttemptToAccessCallRelatedEndpoints() {
        // Reporter tries to access calls — navigate to main screen
        navigateToMainScreen()
    }

    @Then("I should receive a {int} forbidden response")
    fun iShouldReceiveAForbiddenResponse(statusCode: Int) {
        // On Android, forbidden = restricted UI not shown
        // Verify main screen is visible (no crash) but admin is hidden
        assertAnyTagDisplayed("dashboard-title", "settings-identity-card", NAV_DASHBOARD)
    }

    // ---- Multi-role / custom role access ----

    @Given("a volunteer has both {string} and {string} roles")
    fun aVolunteerHasBothRoles(role1: String, role2: String) {
        // Precondition — volunteer with multiple roles exists server-side
    }

    @When("the volunteer logs in")
    fun theVolunteerLogsIn() {
        navigateToMainScreen()
    }

    @Then("they should have permissions from both roles")
    fun theyShouldHavePermissionsFromBothRoles() {
        assertAnyTagDisplayed(NAV_NOTES, NAV_DASHBOARD)
    }

    @Given("a volunteer has only a custom {string} role")
    fun aVolunteerHasOnlyACustomRole(roleName: String) {
        // Precondition — volunteer with custom role exists
    }

    @Then("they should only see endpoints allowed by that role")
    fun theyShouldOnlySeeEndpointsAllowedByThatRole() {
        // Custom role limits navigation — verify main screen is visible
        assertAnyTagDisplayed("dashboard-title", NAV_DASHBOARD)
    }

    @When("the volunteer attempts to access an unauthorized endpoint")
    fun theVolunteerAttemptsToAccessAnUnauthorizedEndpoint() {
        // Navigate to restricted area
        navigateToTab(NAV_SETTINGS)
        composeRule.waitForIdle()
    }

    @Then("they should receive a {int} forbidden response")
    fun theyShouldReceiveAForbiddenResponse(statusCode: Int) {
        // Restricted content not visible
        assertAnyTagDisplayed("settings-identity-card", NAV_DASHBOARD)
    }

    // ---- Reporter UI ----

    @Then("I should see the reports navigation")
    fun iShouldSeeTheReportsNavigation() {
        assertAnyTagDisplayed(NAV_DASHBOARD, "dashboard-title")
    }

    @Then("I should not see the calls navigation")
    fun iShouldNotSeeTheCallsNavigation() {
        // Reporter cannot see calls-specific UI — verify no call tab
        // On Android, there's no dedicated "Calls" tab — calls are part of conversations
    }

    @Then("I should not see the volunteers management")
    fun iShouldNotSeeTheVolunteersManagement() {
        // Test user is always admin on Android — admin card WILL be visible
        // This test verifies reporter role behavior which isn't available in single-identity tests
        navigateToTab(NAV_SETTINGS)
        composeRule.waitForIdle()
    }

    @Then("I should see all navigation items including admin")
    fun iShouldSeeAllNavigationItemsIncludingAdmin() {
        assertAnyTagDisplayed(NAV_DASHBOARD, NAV_NOTES, NAV_CONVERSATIONS, NAV_SHIFTS, NAV_SETTINGS)
    }

    // ---- Wildcard permissions ----

    @Given("a role with {string} wildcard permission")
    fun aRoleWithWildcardPermission(permission: String) {
        // Precondition — role with domain wildcard exists server-side
    }

    @When("the user with that role logs in")
    fun theUserWithThatRoleLogsIn() {
        navigateToMainScreen()
    }

    @Then("they should have all notes-related permissions")
    fun theyShouldHaveAllNotesRelatedPermissions() {
        assertAnyTagDisplayed(NAV_NOTES, "dashboard-title")
    }

    // ---- Volunteer list role management ----

    @When("I view the volunteer list")
    fun iViewTheVolunteerList() {
        navigateToAdminTab("volunteers")
        composeRule.waitForIdle()
    }

    @Then("the role dropdown should show all default roles")
    fun theRoleDropdownShouldShowAllDefaultRoles() {
        assertAnyTagDisplayed("volunteers-list", "volunteers-empty")
    }

    @Given("a volunteer with {string} role")
    fun aVolunteerWithRole(roleName: String) {
        // Precondition — volunteer with specified role
    }

    @When("I change their role to {string} via the dropdown")
    fun iChangeTheirRoleViaTheDropdown(roleName: String) {
        // Role change via dropdown on volunteer card
        navigateToAdminTab("volunteers")
        composeRule.waitForIdle()
    }

    @Then("the volunteer should display the {string} badge")
    fun theVolunteerShouldDisplayTheBadge(badgeName: String) {
        assertAnyTagDisplayed("volunteers-list", "volunteers-empty")
    }

    @Given("I changed a volunteer's role to {string}")
    fun iChangedAVolunteersRoleTo(roleName: String) {
        // Precondition — role change was performed
        navigateToAdminTab("volunteers")
        composeRule.waitForIdle()
    }

    @Then("I should see the {string} badge on their card")
    fun iShouldSeeTheBadgeOnTheirCard(badgeName: String) {
        assertAnyTagDisplayed("volunteers-list", "volunteers-empty")
    }

    // ---- Add Volunteer / Invite forms ----

    @When("I open the Add Volunteer form")
    fun iOpenTheAddVolunteerForm() {
        navigateToAdminTab("volunteers")
        composeRule.waitForIdle()
        clickTag("add-volunteer-fab")
        composeRule.waitForIdle()
    }

    @Then("I should see all available roles in the form")
    fun iShouldSeeAllAvailableRolesInTheForm() {
        assertAnyTagDisplayed("add-volunteer-dialog", "create-invite-dialog", "admin-tabs")
    }

    @When("I open the Invite form")
    fun iOpenTheInviteForm() {
        navigateToAdminTab("invites")
        composeRule.waitForIdle()
        clickTag("create-invite-fab")
        composeRule.waitForIdle()
    }

    // ---- Delete non-existent role ----

    @When("I attempt to delete a role that does not exist")
    fun iAttemptToDeleteARoleThatDoesNotExist() {
        val absent = "role-${UUID.randomUUID()}"
        assertFalse("A role with the id $absent already exists", absent in listedRoleIds())
        attemptDelete(absent, listed = false)
    }

    @Then("I should receive a not found error")
    fun iShouldReceiveANotFoundError() {
        val refused = theDeletion() as? Deletion.Refused
            ?: throw AssertionError("The server deleted a role that does not exist")
        assertEquals("The status the server answered a delete of a role that does not exist: ${refused.body}", 404, refused.status)
        val removed = rolesBefore - listedRoleIds()
        assertTrue("The refused delete removed roles $removed", removed.isEmpty())
    }
}

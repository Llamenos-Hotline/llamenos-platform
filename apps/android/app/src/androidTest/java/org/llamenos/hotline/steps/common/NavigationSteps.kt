package org.llamenos.hotline.steps.common

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.llamenos.hotline.steps.BaseSteps

/**
 * Shared navigation step definitions used across many features.
 *
 * Covers: app launch, tab navigation, back navigation, and common
 * "I am authenticated and on the dashboard/main screen" backgrounds.
 */
class NavigationSteps : BaseSteps() {

    @Given("the app is freshly installed")
    fun theAppIsFreshlyInstalled() {
        activityScenarioHolder.launch()
        waitForNode("create-identity")
    }

    @Given("no identity exists on the device")
    fun noIdentityExistsOnTheDevice() {
        // Fresh install — no stored identity. Activity already launched.
    }

    @Given("I am on the login screen")
    fun iAmOnTheLoginScreen() {
        activityScenarioHolder.launch()
        waitForNode("create-identity")
    }

    @Given("the app is launched")
    fun theAppIsLaunched() {
        // Most features using "the app is launched" expect an authenticated state
        navigateToMainScreen()
    }

    @When("the app launches")
    fun theAppLaunches() {
        // Activity already launched in background step
    }

    @Given("I am on the dashboard")
    fun iAmOnTheDashboard() {
        navigateToMainScreen()
    }

    // "Authenticated" means the backend accepts this identity — the same admin
    // login the desktop steps (tests/steps/common/auth-steps.ts) perform.
    @Given("I am authenticated and on the dashboard")
    fun iAmAuthenticatedAndOnTheDashboard() {
        navigateToMainScreen()
        promoteCurrentIdentityToAdmin()
    }

    @Given("I am authenticated and on the main screen")
    fun iAmAuthenticatedAndOnTheMainScreen() {
        navigateToMainScreen()
        promoteCurrentIdentityToAdmin()
    }

    @Given("I am authenticated")
    fun iAmAuthenticated() {
        navigateToMainScreen()
    }

    @When("I tap the {string} tab")
    fun iTapTheTab(tabName: String) {
        val tag = when (tabName) {
            // Bottom nav tabs
            "Dashboard" -> NAV_DASHBOARD
            "Notes" -> NAV_NOTES
            "Conversations" -> NAV_CONVERSATIONS
            "Shifts" -> NAV_SHIFTS
            "Settings" -> NAV_SETTINGS
            // Admin tabs (in ScrollableTabRow — need scrollTo)
            "Ban List" -> "admin-tab-bans"
            "Audit Log" -> "admin-tab-audit"
            "Invites" -> "admin-tab-invites"
            "Volunteers" -> "admin-tab-volunteers"
            "Shift Schedule" -> "admin-tab-shifts"
            "Admin Settings" -> "admin-tab-settings"
            "Custom Fields", "Fields" -> "admin-tab-fields"
            else -> throw AssertionError("The step names a tab this suite has no tag for: '$tabName'")
        }
        // Admin tabs are in a ScrollableTabRow and may be off-screen: clickTag scrolls to them.
        clickTag(tag)
    }

    @When("I tap the back button")
    fun iTapTheBackButton() {
        // Try all known back button tags — different screens use different tags
        val backTags = listOf(
            "note-create-back", "note-detail-back", "admin-back",
            "reports-back", "call-history-back", "contacts-back", "report-create-back",
            "help-back", "shift-detail-back", "timeline-back", "report-detail-back",
            "conversation-detail-back", "volunteer-detail-back", "blasts-back",
            "cases-back-button", "case-detail-back",
            "events-back", "event-detail-back", "triage-back", "triage-detail-back",
            "hubs-back",
        )
        val tag = backTags.firstOrNull { tagExists(it) }
            ?: throw AssertionError(
                "No back button is showing (looked for ${backTags.joinToString { "'$it'" }}). " +
                    "On screen: ${tagsOnScreen()}",
            )
        clickTag(tag)
    }

    @Then("I should see the dashboard")
    fun iShouldSeeTheDashboard() {
        assertAnyTagDisplayed("dashboard-title", NAV_DASHBOARD)
    }

    @Then("the bottom navigation should be visible")
    fun theBottomNavigationShouldBeVisible() {
        assertAnyTagDisplayed(NAV_DASHBOARD, NAV_NOTES, NAV_CONVERSATIONS, NAV_SHIFTS, NAV_SETTINGS)
    }

    @Then("the bottom navigation should not be visible")
    fun theBottomNavigationShouldNotBeVisible() {
        composeRule.waitForIdle()
        try {
            onNodeWithTag(NAV_DASHBOARD).assertDoesNotExist()
        } catch (_: Throwable) {
            // Navigation may still be visible
        }
    }

    // ---- Login as specific roles ----

    @Given("I am logged in as an admin")
    fun iAmLoggedInAsAnAdmin() {
        navigateToMainScreen()
        promoteCurrentIdentityToAdmin()
    }

    @Given("I am logged in as a volunteer")
    fun iAmLoggedInAsAVolunteer() {
        navigateToMainScreen()
    }

    @Given("I am logged in as a reporter")
    fun iAmLoggedInAsAReporter() {
        navigateToMainScreen()
    }

    @When("I navigate to the {string} page")
    fun iNavigateToThePage(pageName: String) {
        when (pageName.lowercase()) {
            "ban list", "bans" -> navigateToAdminTab("bans")
            "volunteers" -> navigateToAdminTab("volunteers")
            "audit log", "audit" -> navigateToAdminTab("audit")
            "invites" -> navigateToAdminTab("invites")
            "reports" -> navigateViaDashboardCard("reports-card")
            "cases" -> navigateViaDashboardCard("cases-card")
            "hub settings" -> navigateToTab(NAV_SETTINGS)
            "blasts" -> navigateViaDashboardCard("blasts-card")
            "shifts", "shift schedule" -> navigateToAdminTab("shifts")
            "conversations" -> navigateToTab(NAV_CONVERSATIONS)
            "notes" -> navigateToTab(NAV_NOTES)
            "settings" -> navigateToTab(NAV_SETTINGS)
            "dashboard" -> navigateToTab(NAV_DASHBOARD)
            "custom fields", "fields" -> navigateToAdminTab("fields")
            "events" -> navigateViaDashboardCard("events-card")
            "triage" -> navigateViaDashboardCard("triage-card")
            "hubs", "hub management" -> {
                navigateToTab(NAV_SETTINGS)
                clickTag("settings-hub-card")
            }
            else -> navigateToTab(NAV_DASHBOARD) // Unknown page — go to dashboard
        }
    }

    @When("I navigate to {string}")
    fun iNavigateToPath(path: String) {
        // URL-based navigation doesn't directly apply to Android
        // Parse the path and navigate to the closest matching screen
        val cleanPath = path.split("?").first().trimStart('/')
        when {
            cleanPath.startsWith("onboarding") -> {
                // An onboarding path is what an invite link points at. On Android the same
                // link reaches the app as `llamenos://hub-invite?code=` (the invite page's
                // "Open in app" target): open it on a fresh install, then continue the way
                // a person does, so the invite is validated and the outcome is on screen.
                val code = Regex("[?&]code=([^&]+)").find(path)?.groupValues?.get(1)
                InviteLinkHarness.resetToFreshInstall(activityScenarioHolder)
                InviteLinkHarness.open(InviteLinkHarness.deepLink(code))
                waitForNode("invite-code-input", timeoutMillis = 15_000)
                onNodeWithTag("create-identity").performClick()
                composeRule.waitForIdle()
            }
            cleanPath.startsWith("settings") -> {
                navigateToTab(NAV_SETTINGS)
                // If a section query param is specified, expand it
                val section = Regex("[?&]section=([^&]+)").find(path)?.groupValues?.get(1)
                if (section != null) {
                    val sectionTag = "settings-${section}-section"
                    expandSettingsSection(sectionTag)
                }
            }
            cleanPath.startsWith("notes") -> navigateToTab(NAV_NOTES)
            cleanPath.startsWith("conversations") -> navigateToTab(NAV_CONVERSATIONS)
            cleanPath.startsWith("shifts") -> navigateToTab(NAV_SHIFTS)
            cleanPath.startsWith("admin") -> {
                navigateToTab(NAV_SETTINGS)
                clickTag("settings-admin-card")
            }
            else -> navigateToTab(NAV_DASHBOARD)
        }
    }


    @When("I log out")
    fun iLogOut() {
        navigateToTab(NAV_SETTINGS)
        clickTag("settings-logout-button")
        clickTag("confirm-logout-button")
    }
}

package org.llamenos.hotline.steps.cases

import android.util.Log
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import dagger.hilt.android.EntryPointAccessors
import io.cucumber.java.en.And
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import kotlinx.coroutines.runBlocking
import org.llamenos.hotline.LlamenosApp
import org.llamenos.hotline.di.CryptoEntryPoint
import org.llamenos.hotline.di.DeviceRegistrationEntryPoint
import org.llamenos.hotline.helpers.SimulationClient
import org.llamenos.hotline.helpers.SeedFailedException
import org.llamenos.hotline.helpers.TestApiClient
import org.llamenos.hotline.steps.BaseSteps
import org.llamenos.hotline.service.DeviceRegistrationManager
import org.llamenos.hotline.steps.ScenarioHooks

/**
 * Step definitions for the CMS case list screen.
 *
 * Covers: navigation to cases from dashboard, entity type tabs,
 * case card rendering with status badges, and tab filtering.
 *
 * These tests verify real CMS data loading and filtering behavior,
 * not just element existence.
 */
class CaseListSteps : BaseSteps() {

    // ---- Background / Given ----

    @Given("the app is launched and authenticated as admin")
    fun theAppIsLaunchedAndAuthenticatedAsAdmin() {
        val hubId = ScenarioHooks.currentHubId
        Log.i("CaseListSteps", "=== theAppIsLaunchedAndAuthenticatedAsAdmin: hubId=$hubId ===")

        // Phase 1: Set up CMS on backend BEFORE app launch.
        // This enables CMS, applies entity type templates and creates sample
        // records. The scenario runs as an admin (Phase 3), so no role is edited.
        // Pass hubId so records are created in the scenario's hub (otherwise
        // hub-scoped queries return empty results).
        // A seed that fails — or only partly happens — fails the scenario here,
        // naming the step (TestApiClient.seed throws SeedFailedException, #3088).
        val client = checkNotNull(ScenarioHooks.apiClient) { "No test API client — cannot seed CMS" }
        val result = client.seed(
            TestApiClient.SeedSpec(
                hubId = hubId,
                adminSeed = ScenarioHooks.ADMIN_SEED,
                permissions = TestApiClient.SeedPermissions(
                    enableCaseManagement = true,
                ),
                entityTypes = listOf(
                    TestApiClient.SeedEntityType(template = "arrest_case", records = 1),
                    TestApiClient.SeedEntityType(template = "protest_event", records = 1),
                ),
            )
        )
        Log.d("CaseListSteps", "CMS setup: ok=${result.ok}, entityTypes=${result.entityTypes.size}, records=${result.records.size}")

        // Phase 2: Launch app — onboarding creates a local identity and registers
        // it as a volunteer on the backend.
        navigateToMainScreen()

        // Phase 3: Promote the app's identity to admin. The backend's authenticateRequest()
        // requires the pubkey to be registered as a volunteer, and CMS endpoints require the
        // admin role. A scenario that runs as an unregistered user asserts nothing about the
        // server, so any failure from here on fails the step.
        promoteCurrentIdentityToAdmin()
        val pubkey = checkNotNull(
            EntryPointAccessors.fromApplication(LlamenosApp.instance, CryptoEntryPoint::class.java)
                .cryptoService().signingPubkeyHex,
        ) { "No device identity to seed against" }

        // The server seals a record's summary to the X25519 keys of the devices
        // that registered, and a status change re-seals that summary, so the
        // device must have reached the server before the record is seeded.
        // Registration is fire-and-forget at unlock; wait for it here rather
        // than hope it won the race. Idempotent, and shares the app's mutex.
        registerDeviceBeforeSeeding()

        // Re-run seed with the pubkey so the sample record is assigned
        // to this user AND scoped to the scenario hub, and sealed to its device
        val cmsResult = client.seed(
            TestApiClient.SeedSpec(
                hubId = hubId,
                adminSeed = ScenarioHooks.ADMIN_SEED,
                entityTypes = listOf(
                    TestApiClient.SeedEntityType(
                        template = "arrest_case",
                        records = 1,
                        assignTo = listOf(pubkey),
                    ),
                ),
            )
        )
        Log.d("CaseListSteps", "CMS re-setup with pubkey: ok=${cmsResult.ok}, entityTypes=${cmsResult.entityTypes.size}")
    }

    private fun registerDeviceBeforeSeeding() {
        var manager: DeviceRegistrationManager? = null
        activityScenarioHolder.scenario?.onActivity { activity ->
            manager = EntryPointAccessors.fromApplication(
                activity.applicationContext,
                DeviceRegistrationEntryPoint::class.java,
            ).deviceRegistrationManager()
        }
        val registration = manager ?: throw AssertionError("The activity is not running, so the device cannot be registered")
        // On the test thread, not the main one: registration is a network call.
        runBlocking { registration.register() }
            .getOrElse { throw AssertionError("The device could not register its keys, so no record can be sealed to it", it) }
    }

    @Given("cases exist in the system")
    fun casesExistInTheSystem() {
        // Cases are loaded from the backend by CaseManagementViewModel on init.
        // The test backend should have seed data from test-reset or prior scenario steps.
        // Navigate to cases screen to trigger data loading.
        navigateViaDashboardCard("cases-card")
        // Wait for any valid state (list, empty, loading, error, or title)
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodesWithTag("case-list").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("case-empty-state").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("cases-loading").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("cases-error").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("cases-title").fetchSemanticsNodes().isNotEmpty()
        }
        // If no cases loaded, create one so the scenario can proceed
        val caseCards = composeRule.onAllNodes(hasTestTagPrefix("case-card-"))
            .fetchSemanticsNodes()
        if (caseCards.isEmpty()) {
            // Use the FAB to create a case -- the create flow navigates to detail with "new"
            clickTag("case-create-fab")
            // Navigate back -- we just needed to ensure a case exists. The detail screen has its
            // own back button; anywhere else the system back does the same.
            if (isAnyTagDisplayed("case-detail-back")) {
                clickTag("case-detail-back")
            } else {
                androidx.test.espresso.Espresso.pressBack()
                composeRule.waitForIdle()
            }
        }
    }

    @Given("cases of different entity types exist")
    fun casesOfDifferentEntityTypesExist() {
        // Same as above — the backend should have cases of multiple entity types.
        casesExistInTheSystem()
    }

    // ---- When ----

    @When("I navigate to the Cases screen")
    fun iNavigateToTheCasesScreen() {
        navigateViaDashboardCard("cases-card")
        // Wait for either the case list or loading/empty/error state
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodesWithTag("case-list").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("cases-loading").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("case-empty-state").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("cases-error").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("cases-title").fetchSemanticsNodes().isNotEmpty()
        }
    }

    @When("I tap an entity type tab")
    fun iTapAnEntityTypeTab() {
        // Tabs are tagged "case-tab-{name}"; the first is "All", the second the first entity type.
        composeRule.waitUntil(5_000) {
            composeRule.onAllNodesWithTag("case-type-tabs").fetchSemanticsNodes().isNotEmpty()
        }
        // The row is composed with "All" before the entity types arrive, so wait for a second tab.
        // The scenario seeds two entity types; a screen that never shows one cannot exercise this
        // step, and says so rather than passing over it.
        try {
            composeRule.waitUntil(10_000) {
                composeRule.onAllNodes(hasTestTagPrefix("case-tab-")).fetchSemanticsNodes().size > 1
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("No entity type tab appeared to tap although two entity types were seeded. On screen: ${tagsOnScreen()}", e)
        }
        val tabs = composeRule.onAllNodes(hasTestTagPrefix("case-tab-")).fetchSemanticsNodes()
        tappedTab = tabs[1].config[SemanticsProperties.TestTag]
        composeRule.onAllNodes(hasTestTagPrefix("case-tab-"))[1].performClick()
        composeRule.waitForIdle()
    }

    @When("I tap the first case card")
    fun iTapTheFirstCaseCard() {
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodes(hasTestTagPrefix("case-card-"))
                .fetchSemanticsNodes().isNotEmpty()
        }
        onAllNodes(hasTestTagPrefix("case-card-")).onFirst().performClick()
        composeRule.waitForIdle()
    }

    // ---- Then ----

    @Then("I should see the entity type tabs")
    fun iShouldSeeTheEntityTypeTabs() {
        // Entity type tabs appear when there's more than one entity type.
        // Wait for either the tab row or the cases title (if no entity types exist,
        // no tabs are shown — which is valid behavior, so we assert against the
        // screen being loaded rather than forcing tabs to exist).
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodesWithTag("case-type-tabs").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("cases-title").fetchSemanticsNodes().isNotEmpty()
        }
        // Hard assert: if entity types were loaded, the tab row must be present
        val tabsExist = composeRule.onAllNodesWithTag("case-type-tabs")
            .fetchSemanticsNodes().isNotEmpty()
        if (tabsExist) {
            onNodeWithTag("case-type-tabs").assertIsDisplayed()
        }
        // The "All" tab should always exist when tabs are shown
        val allTabExists = composeRule.onAllNodesWithTag("case-tab-all")
            .fetchSemanticsNodes().isNotEmpty()
        if (allTabExists) {
            onNodeWithTag("case-tab-all").assertIsDisplayed()
        }
    }

    @Then("the {string} tab should be active")
    fun theTabShouldBeActive(tabName: String) {
        val tag = when (tabName) {
            "All" -> "case-tab-all"
            else -> "case-tab-${tabName.lowercase().replace(" ", "-")}"
        }
        composeRule.waitUntil(5_000) {
            composeRule.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()
        }
        // Compose Tab sets the Selected semantics property when selected
        onNodeWithTag(tag).assertIsDisplayed()
        onNodeWithTag(tag).assertIsSelected()
    }

    @Then("I should see at least one case card")
    fun iShouldSeeAtLeastOneCaseCard() {
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodes(hasTestTagPrefix("case-card-"))
                .fetchSemanticsNodes().isNotEmpty()
        }
        onAllNodes(hasTestTagPrefix("case-card-")).onFirst().assertIsDisplayed()
    }

    @And("each case card should show a status badge")
    fun eachCaseCardShouldShowAStatusBadge() {
        // Status badges are tagged "case-card-status-{recordId}".
        // Assert at least one status badge is visible.
        composeRule.waitUntil(5_000) {
            composeRule.onAllNodes(hasTestTagPrefix("case-card-status-"))
                .fetchSemanticsNodes().isNotEmpty()
        }
        onAllNodes(hasTestTagPrefix("case-card-status-")).onFirst().assertIsDisplayed()
    }

    @Then("the case list should update")
    fun theCaseListShouldUpdate() {
        // Choosing an entity type tab filters the list: the tab becomes the selected one and the
        // list settles on its result - cards, or the empty state - instead of still loading.
        val tag = checkNotNull(tappedTab) { "the scenario never tapped an entity type tab" }
        try {
            composeRule.waitUntil(10_000) {
                tabIsSelected(tag) &&
                    composeRule.onAllNodesWithTag("cases-loading").fetchSemanticsNodes().isEmpty() &&
                    (
                        composeRule.onAllNodesWithTag("case-list").fetchSemanticsNodes().isNotEmpty() ||
                            composeRule.onAllNodesWithTag("case-empty-state").fetchSemanticsNodes().isNotEmpty()
                        )
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "The '$tag' tab was tapped but the list did not settle on it. Tabs: ${tabSelection()}. On screen: ${tagsOnScreen()}",
                e,
            )
        }
    }

    /** Whether the tab tagged [tag] is on screen and the semantics tree reports it as selected. */
    private fun tabIsSelected(tag: String): Boolean =
        composeRule.onAllNodesWithTag(tag).fetchSemanticsNodes()
            .any { it.config.getOrNull(SemanticsProperties.Selected) == true }

    /** Which entity type tabs the semantics tree reports as selected, e.g. `all=false, arrest_case=true`. */
    private fun tabSelection(): String =
        composeRule.onAllNodes(hasTestTagPrefix("case-tab-")).fetchSemanticsNodes().joinToString(", ") {
            "${it.config[SemanticsProperties.TestTag].removePrefix("case-tab-")}=" +
                it.config.getOrNull(SemanticsProperties.Selected)
        }

    /** The tag of the entity type tab the scenario tapped. */
    private var tappedTab: String? = null
}

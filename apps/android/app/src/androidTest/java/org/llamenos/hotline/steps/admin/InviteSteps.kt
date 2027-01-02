package org.llamenos.hotline.steps.admin

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import dagger.hilt.android.EntryPointAccessors
import org.llamenos.hotline.LlamenosApp
import org.llamenos.hotline.di.CryptoEntryPoint
import org.llamenos.hotline.helpers.SimulationClient
import org.llamenos.hotline.steps.BaseSteps
import org.llamenos.hotline.steps.ScenarioHooks
import org.llamenos.hotline.steps.common.InviteLinkHarness

/**
 * Step definitions for invite-onboarding.feature scenarios.
 *
 * The create/list steps drive the real admin UI and then verify the result
 * against `GET /api/invites` (signed as the test admin) — the endpoint the app
 * itself calls since #1047. A broken path fails the step: before the fix the
 * app called `/api/admin/invites`, which the server has never mounted.
 *
 * Uses InviteDialog/InvitesTab UI testTags: create-invite-fab, create-invite-dialog,
 * invite-name-input, invite-phone-input, create-volunteer-invite, create-admin-invite,
 * created-invite-code, copy-created-invite, close-invite-dialog, invites-list,
 * invites-empty, invite-card-{id}, invite-name-{id}, invite-code-{id},
 * invite-role-{id}, invite-status-{id}, copy-invite-{id}, revoke-invite-{id}.
 */
class InviteSteps : BaseSteps() {

    private val json = Json { ignoreUnknownKeys = true }

    /** The name typed into the create-invite dialog by this scenario. */
    private var createdInviteName: String? = null

    /** The invite this scenario revoked — for the redemption and audit checks. */
    private var revokedInviteCode: String? = null

    // ---- Invite creation ----

    @When("I create an invite for a new volunteer")
    fun iCreateAnInviteForANewVolunteer() {
        val name = "E2E Invite ${System.currentTimeMillis()}"
        makeCurrentIdentityAnInvitingHubAdmin(ScenarioHooks.currentHubId)
        navigateToAdminTab("invites")
        waitForNode("create-invite-fab")
        clickTag("create-invite-fab")
        composeRule.waitForIdle()
        waitForNode("invite-name-input")
        typeIntoTag("invite-name-input", name, clear = true)
        // An invite names a number the hotline can dial (#2192): the server refuses an
        // empty or malformed one, and the dialog sends exactly what the field holds.
        typeIntoTag("invite-phone-input", "+1212${System.currentTimeMillis().toString().takeLast(7)}", clear = true)
        composeRule.waitForIdle()
        clickTag("create-volunteer-invite")
        createdInviteName = name
    }

    @Then("an invite link should be generated")
    fun anInviteLinkShouldBeGenerated() {
        waitForNode("created-invite-code", 10_000)
        onNodeWithTag("created-invite-code").assertIsDisplayed()
        // The create must have landed server-side, readable through the exact
        // endpoint the app lists from. A 404 here fails the step.
        val invite = findCreatedInvite()
        check(invite != null) {
            "GET /api/invites has no invite named '$createdInviteName' — the create did not reach the server"
        }
    }

    @When("I dismiss the invite link card")
    fun iDismissTheInviteLinkCard() {
        // The card first, not the button: `close-invite-dialog` is there from the moment the
        // dialog opens, as Cancel. Pressed while the create is still in flight, the card can
        // replace the form under the press, which then misses and leaves the dialog open (#4381).
        waitForNode("created-invite-code", 10_000)
        clickTag("close-invite-dialog")
        try {
            composeRule.waitUntil(5_000) { !tagExists("create-invite-dialog") }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("The invite dialog is still open after pressing Done. On screen: ${tagsOnScreen()}", e)
        }
    }

    @Then("the volunteer name should appear in the pending invites list")
    fun theVolunteerNameShouldAppearInThePendingInvitesList() {
        val name = checkNotNull(createdInviteName) { "No invite was created in this scenario" }
        // A refused create renders `invites-error` and never the list: fail with what
        // the app said rather than a bare timeout on a list that cannot appear.
        composeRule.waitUntil(10_000) {
            onAllNodesWithTag("invites-list").fetchSemanticsNodes().isNotEmpty() ||
                onAllNodesWithTag("invites-error").fetchSemanticsNodes().isNotEmpty()
        }
        val refused = onAllNodes(hasAnyAncestor(hasTestTag("invites-error")))
            .fetchSemanticsNodes()
            .flatMap { node -> runCatching { node.config[SemanticsProperties.Text] }.getOrNull().orEmpty() }
            .joinToString(" ") { it.text }
        check(onAllNodesWithTag("invites-error").fetchSemanticsNodes().isEmpty()) {
            "Creating the invite failed in the app: $refused"
        }
        assertListShowsText("invites-list", name)
        val invite = findCreatedInvite()
        check(invite != null && invite.usedAt == null) {
            "GET /api/invites does not list an unused invite named '$name'"
        }
    }

    @When("I revoke the invite")
    fun iRevokeTheInvite() {
        val invite = findCreatedInvite()
        check(invite != null) {
            "GET /api/invites has no invite named '$createdInviteName' to revoke"
        }
        revokedInviteCode = invite.code
        // The card carries the invite code in its tag (`Invite.id` == code), so
        // the step drives the exact card for the invite this scenario created.
        clickTagInList("invites-list", "revoke-invite-${invite.code}", 10_000)
    }

    @Then("the volunteer name should no longer appear in the list")
    fun theVolunteerNameShouldNoLongerAppearInTheList() {
        val name = checkNotNull(createdInviteName) { "No invite was created in this scenario" }
        val code = checkNotNull(revokedInviteCode) { "No invite was revoked in this scenario" }

        fun cardShown() = runCatching {
            onAllNodes(hasTestTagPrefix("invite-name-"))
                .fetchSemanticsNodes()
                .any { node ->
                    runCatching { node.config[SemanticsProperties.Text] }
                        .getOrNull()
                        ?.any { it.text == name } == true
                }
        }.getOrDefault(true)

        // UI: the card is gone from the pending list.
        try {
            composeRule.waitUntil(10_000) { !cardShown() }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("The invite card for '$name' is still listed 10s after revoke. On screen: ${tagsOnScreen()}", e)
        }

        // Server: the invite row is gone (revocation deletes it). The app removes the
        // card optimistically, before its DELETE has landed, so the wait above proves
        // nothing about the server: wait for the row itself.
        try {
            composeRule.waitUntil(10_000) { findCreatedInvite() == null }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("GET /api/invites still lists invite '$name' after revoke", e)
        }
        // A refused DELETE puts the card back: it must still be gone now the request settled.
        composeRule.waitForIdle()
        check(!cardShown()) { "The invite card for '$name' came back after revoke" }

        // Server: the link is dead — redeeming the revoked code is rejected.
        val status = SimulationClient.attemptRedeemInvite(code)
        check(status !in 200..299) {
            "POST /api/invites/redeem accepted a revoked invite (HTTP $status)"
        }

        // Server: the revocation was audited (every admin action is auditable).
        // Invite lifecycle events land on the platform chain, not a hub's.
        val audit = json.parseToJsonElement(SimulationClient.getPlatformAuditLog()).jsonObject
        val audited = audit["entries"]!!.jsonArray.any {
            it.jsonObject["action"]!!.jsonPrimitive.content == "inviteRevoked" &&
                it.jsonObject["details"]!!.jsonObject["code"]!!.jsonPrimitive.content == code
        }
        check(audited) { "No inviteRevoked audit entry for code $code on the platform chain" }
    }

    // ---- Invite onboarding: the link opens the app on a device with no account ----

    /** The code of the invite whose link this scenario opened. */
    private var openedInviteCode: String? = null

    @When("the volunteer opens the invite link")
    fun theVolunteerOpensTheInviteLink() {
        val invite = findCreatedInvite()
        check(invite != null) {
            "GET /api/invites has no unused invite named '$createdInviteName' to open"
        }
        openedInviteCode = invite.code
        // The admin created the invite on this device; the volunteer opens it on a device
        // with no account. Same instrumentation, so put it back to a fresh install first.
        InviteLinkHarness.resetToFreshInstall(activityScenarioHolder)
        InviteLinkHarness.open(InviteLinkHarness.deepLink(invite.code))
    }

    @Then("they should see a welcome screen with their name")
    fun theyShouldSeeAWelcomeScreenWithTheirName() {
        // Android's welcome is the login screen with the invite already in its field:
        // the link carries the code, and the invite is bound to the name the admin typed
        // server-side. The code in the field is what shows the link reached the app.
        val code = checkNotNull(openedInviteCode) { "No invite link was opened in this scenario" }
        waitForNode("invite-code-input", 15_000)
        onNodeWithTag("invite-code-input").assertTextContains(code, substring = true)
    }

    @When("the volunteer completes the onboarding flow")
    fun theVolunteerCompletesTheOnboardingFlow() {
        // The link names no hub (the invite page is deliberately unbranded and hub-less),
        // so the volunteer enters the hub they were told to use, as on iOS.
        typeIntoTag("hub-url-input", TEST_HUB_URL, clear = true)
        composeRule.waitForIdle()
        clickTag("create-identity")
        // Validation passes against the real server only for a live invite; a revoked,
        // used or unknown one stops here with `invite-error` and never reaches PIN set.
        waitForNode("pin-pad", 15_000)
        enterPin("12345678")
        enterPin("12345678")
    }

    @Then("they should arrive at the profile setup or dashboard")
    fun theyShouldArriveAtTheProfileSetupOrDashboard() {
        // Redemption is what turns the link into an account: land on the dashboard AND the
        // server knows this device's identity and no longer lists the invite as unused.
        // (`GET /api/invites` lists unredeemed invites only, and 404/403 here throws.)
        waitForNode("dashboard-title", 30_000)
        onNodeWithTag("dashboard-title").assertIsDisplayed()
        val code = checkNotNull(openedInviteCode) { "No invite link was opened in this scenario" }
        val pubkey = checkNotNull(
            EntryPointAccessors.fromApplication(LlamenosApp.instance, CryptoEntryPoint::class.java)
                .cryptoService().signingPubkeyHex,
        ) { "The volunteer's device holds no identity after onboarding" }
        val user = json.parseToJsonElement(SimulationClient.authorizedGet("/api/users/$pubkey")).jsonObject
        check(user["pubkey"]?.jsonPrimitive?.content == pubkey) {
            "GET /api/users/$pubkey did not return the redeemed volunteer: $user"
        }
        val stillUnused = json.parseToJsonElement(SimulationClient.authorizedGet("/api/invites"))
            .jsonObject["invites"]!!.jsonArray
            .any { it.jsonObject["code"]!!.jsonPrimitive.content == code }
        check(!stillUnused) { "Invite $code is still listed as unredeemed after the volunteer onboarded" }
    }

    // ---- Server-side verification ----

    private data class ServerInvite(val code: String, val name: String, val usedAt: String?)

    /**
     * `GET /api/invites` as the test admin and find this scenario's invite by
     * name. Throws on any non-2xx — the assertion is the response, so a broken
     * path is a failed step, not an empty list.
     */
    private fun findCreatedInvite(): ServerInvite? {
        val name = createdInviteName ?: return null
        val body = SimulationClient.authorizedGet("/api/invites")
        return json.parseToJsonElement(body).jsonObject["invites"]!!.jsonArray
            .map { it.jsonObject }
            .filter { it["name"]!!.jsonPrimitive.content == name }
            .map {
                ServerInvite(
                    code = it["code"]!!.jsonPrimitive.content,
                    name = name,
                    usedAt = it["usedAt"]?.jsonPrimitive?.content,
                )
            }
            .firstOrNull { it.usedAt == null }
    }
}

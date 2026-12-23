package org.llamenos.hotline.steps.admin

import dagger.hilt.android.EntryPointAccessors
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.llamenos.hotline.LlamenosApp
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.di.ApiServiceEntryPoint
import org.llamenos.hotline.di.CryptoEntryPoint
import org.llamenos.hotline.helpers.SimulationClient
import org.llamenos.hotline.steps.BaseSteps
import org.llamenos.hotline.steps.ScenarioHooks
import org.llamenos.hotline.ui.admin.permissionGranted
import org.llamenos.protocol.CreateTagBody
import org.llamenos.protocol.TagResponse
import java.util.UUID

/**
 * Steps for security/tag-create-authorization.feature (#3247): under reader groups (#2961) a
 * tag is sealed with only the members epoch's public key, so holding a key no longer refuses a
 * tag — the `tags:create` permission does, on the server.
 *
 * Android has no tag screen, so there is nothing to tap. The member is the app's own identity:
 * the scenario signs the app in, makes that device key a member of the scenario's hub holding a
 * custom role with `tags:view` and nothing else, and submits the tag through the app's own
 * request pipeline ([org.llamenos.hotline.api.ApiService]) — signed by the device key and judged
 * by the server exactly as the app's own writes are. Nothing stored is read back as the hub admin.
 */
class TagAuthorizationSteps : BaseSteps() {

    /** What the server answered to the member's create; null until the member has submitted one. */
    private sealed interface Outcome {
        data class Stored(val tag: TagResponse) : Outcome
        data class Refused(val status: Int, val body: String) : Outcome
    }

    private var slug: String? = null
    private var outcome: Outcome? = null

    private val hubId: String get() = ScenarioHooks.currentHubId

    @Given("a hub member whose role grants viewing tags but not creating them")
    fun aHubMemberWhoseRoleGrantsViewingTagsButNotCreatingThem() {
        navigateToMainScreen()
        val pubkey = checkNotNull(
            EntryPointAccessors.fromApplication(LlamenosApp.instance, CryptoEntryPoint::class.java)
                .cryptoService().signingPubkeyHex,
        ) { "No device identity — navigateToMainScreen() must run first" }
        val roleId = SimulationClient.createHubRole(hubId, listOf("tags:view"))
        val granted = SimulationClient.hubRolePermissions(hubId, roleId)
        assertTrue("The member's role should grant tags:view (holds $granted)", permissionGranted(granted, "tags:view"))
        assertFalse(
            "The member's role must not grant tags:create (holds $granted), or a refusal would say nothing",
            permissionGranted(granted, "tags:create"),
        )
        SimulationClient.addUserToHub(pubkey, "Tag refusal member", hubId, listOf(roleId))
    }

    @When("that member submits a tag named {string} sealed to the hub's members group")
    fun thatMemberSubmitsATagNamedSealedToTheHubsMembersGroup(label: String) {
        val id = UUID.randomUUID().toString()
        val tagSlug = label.lowercase()
        slug = tagSlug
        val sealed = SimulationClient.sealHubValue(
            hubId,
            "tag",
            id,
            buildJsonObject {
                put("label", label)
                put("category", JsonNull)
            },
        )
        val api = EntryPointAccessors.fromApplication(LlamenosApp.instance, ApiServiceEntryPoint::class.java).apiService()
        outcome = runBlocking {
            try {
                Outcome.Stored(
                    api.request<TagResponse>(
                        "POST",
                        "/api/hubs/$hubId/tags",
                        CreateTagBody(id = id, name = tagSlug, sealed = sealed, color = "#ef4444"),
                    ),
                )
            } catch (e: ApiException) {
                Outcome.Refused(e.code, e.message)
            }
        }
    }

    @Then("the server should refuse the tag for want of the tag-create permission")
    fun theServerShouldRefuseTheTagForWantOfTheTagCreatePermission() {
        when (val answered = checkNotNull(outcome) { "No tag was submitted: the \"that member submits a tag\" step did not run" }) {
            is Outcome.Stored -> fail("The server stored the tag ${answered.tag.id} for a member without tags:create")
            is Outcome.Refused -> {
                assertEquals("The server should refuse with 403 (body: ${answered.body})", 403, answered.status)
                assertTrue(
                    "The refusal should name the missing tags:create permission (body: ${answered.body})",
                    answered.body.contains("\"required\":\"tags:create\""),
                )
            }
        }
    }

    @Then("the hub admin reading the hub's tags through the API should find no tag named {string}")
    fun theHubAdminReadingTheHubsTagsThroughTheApiShouldFindNoTagNamed(name: String) {
        assertEquals("The scenario submitted a different tag", slug, name)
        val stored = SimulationClient.hubTagNames(hubId)
        assertFalse("No tag named $name may be stored; the hub lists $stored", name in stored)
    }
}

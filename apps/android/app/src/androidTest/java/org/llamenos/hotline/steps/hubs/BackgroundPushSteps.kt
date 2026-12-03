package org.llamenos.hotline.steps.hubs

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.service.notification.StatusBarNotification
import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import dagger.hilt.android.EntryPointAccessors
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import kotlinx.coroutines.runBlocking
import org.llamenos.hotline.LlamenosApp
import org.llamenos.hotline.R
import org.llamenos.hotline.di.ActiveHubEntryPoint
import org.llamenos.hotline.di.CryptoEntryPoint
import org.llamenos.hotline.helpers.SimulationClient
import org.llamenos.hotline.service.PushService
import org.llamenos.hotline.steps.BaseSteps
import org.llamenos.hotline.steps.ScenarioHooks
import org.unifiedpush.android.connector.data.PushMessage
import kotlin.test.assertEquals
import kotlin.test.assertNotNull

/**
 * Step definitions for the "Background push notification does not switch active hub"
 * scenario in hub-switch.feature.
 *
 * Drives the real [PushService] — the UnifiedPush receiver Android instantiates for a
 * distributor's message — with the minimal VoIP payload the backend sends
 * (`{type: incoming_call, call-id, hub-id}`), then reads back what the app did: the
 * notification it posted to the system and the hub it considers active.
 *
 * The feature names hubs `hub-A` / `hub-B`; those are labels for two real hubs created
 * on the test backend, resolved through [hubIds]. `hub-A` is the scenario hub
 * ([ScenarioHooks.currentHubId]), `hub-B` is a second one created here. The device
 * identity is made a member of both on the hub's own chain.
 */
class BackgroundPushSteps : BaseSteps() {

    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val targetContext: Context get() = instrumentation.targetContext

    /** Feature label ("hub-A") to the id of the real hub it stands for. */
    private val hubIds = mutableMapOf<String, String>()

    /** The hub the scenario made active before the push arrived. */
    private var initiallyActiveHubId: String? = null

    private val activeHubId: String?
        get() = EntryPointAccessors
            .fromApplication(LlamenosApp.instance, ActiveHubEntryPoint::class.java)
            .activeHubState()
            .activeHubId.value

    // ---- Given ----

    @Given("I am authenticated and hub {string} is the active hub")
    fun authenticatedWithActiveHub(label: String) {
        // A posted notification is dropped without this runtime permission on API 33+.
        // Granted before the app launches so it is never asked for on screen.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            instrumentation.uiAutomation.grantRuntimePermission(
                targetContext.packageName,
                Manifest.permission.POST_NOTIFICATIONS,
            )
        }

        navigateToMainScreen()
        promoteCurrentIdentityToAdmin()

        val hubId = ScenarioHooks.currentHubId
        check(hubId.isNotEmpty()) { "No scenario hub — ScenarioHooks.createScenarioHub() must run first" }
        hubIds[label] = hubId
        makeCurrentIdentityAnInvitingHubAdmin(hubId)

        // The scenario hook already activated this hub; activate it again here because the
        // Given IS the statement that it is active, and the app may have reconciled its
        // active hub against the hub list since the hook ran.
        val hubState = EntryPointAccessors
            .fromApplication(LlamenosApp.instance, ActiveHubEntryPoint::class.java)
            .activeHubState()
        runBlocking { hubState.setActiveHub(hubId) }
        assertEquals(hubId, activeHubId, "hub '$label' was not made the active hub")
        initiallyActiveHubId = hubId
    }

    @Given("I am also a member of hub {string}")
    fun alsoMemberOfHub(label: String) {
        val hub = SimulationClient.createTestHub("android-push-hub-$label-${System.currentTimeMillis()}")
        check(hub.id.isNotEmpty()) { "Failed to create hub '$label': ${hub.error}" }
        val pubkey = checkNotNull(
            EntryPointAccessors.fromApplication(LlamenosApp.instance, CryptoEntryPoint::class.java)
                .cryptoService().signingPubkeyHex,
        ) { "No device identity — the authentication step must run first" }
        SimulationClient.addHubMember(pubkey, hub.id, listOf("role-hub-admin"))
        hubIds[label] = hub.id
        Log.d(TAG, "Device is a member of '$label' (${hub.id})")
    }

    // ---- When ----

    @When("an incoming call UnifiedPush notification arrives for hub {string}")
    fun incomingCallPushArrives(label: String) {
        val hubId = hubIdFor(label)
        val notifications = targetContext.getSystemService(NotificationManager::class.java)
        check(notifications.areNotificationsEnabled()) {
            "Notifications are disabled for ${targetContext.packageName}: a posted call notification would be dropped"
        }
        // Only a notification posted by THIS push may satisfy the assertion below.
        notifications.cancelAll()

        val payload = """{"type":"incoming_call","call-id":"push-ref-${System.nanoTime()}","hub-id":"$hubId"}"""
        val message = PushMessage(payload.toByteArray(Charsets.UTF_8), false)

        // Android instantiates a manifest receiver and calls onReceive on the main thread.
        // Hilt injects PushService's fields in the generated onReceive; an intent with no
        // UnifiedPush token is ignored by the connector, so this injects and does nothing
        // else. Then the message is delivered exactly as the connector delivers it.
        instrumentation.runOnMainSync {
            val service = PushService()
            service.onReceive(targetContext, Intent())
            service.onMessage(targetContext, message, "default")
        }
    }

    // ---- Then ----

    @Then("hub {string} remains the active hub")
    fun hubRemainsActive(label: String) {
        assertEquals(hubIdFor(label), activeHubId, "the push moved the active hub away from '$label'")
    }

    @Then("the call notification is shown without switching hub context")
    fun callNotificationShownWithoutSwitching() {
        val expectedTitle = targetContext.getString(R.string.incoming_call)
        val expectedText = targetContext.getString(R.string.incoming_call_body)
        val notifications = targetContext.getSystemService(NotificationManager::class.java)

        val deadline = System.currentTimeMillis() + 10_000
        var posted: StatusBarNotification? = null
        while (posted == null && System.currentTimeMillis() < deadline) {
            posted = notifications.activeNotifications.firstOrNull { it.notification.channelId == CALLS_CHANNEL }
            if (posted == null) Thread.sleep(100)
        }
        assertNotNull(posted, "no notification on channel $CALLS_CHANNEL after the push")
        val extras = posted.notification.extras
        assertEquals(expectedTitle, extras.getCharSequence(Notification.EXTRA_TITLE)?.toString())
        assertEquals(expectedText, extras.getCharSequence(Notification.EXTRA_TEXT)?.toString())
        assertNotNull(posted.notification.contentIntent, "the call notification has no tap target")

        // Checked after the notification is visible: a switch made on the push path would
        // have happened before the notification was posted.
        assertEquals(
            checkNotNull(initiallyActiveHubId) { "no hub was made active before the push" },
            activeHubId,
            "the call notification moved the active hub",
        )
    }

    private fun hubIdFor(label: String): String =
        checkNotNull(hubIds[label]) { "hub '$label' was never set up by this scenario (known: ${hubIds.keys})" }

    private companion object {
        const val TAG = "BackgroundPushSteps"
        const val CALLS_CHANNEL = "llamenos_calls"
    }
}

package org.llamenos.hotline.steps

import android.os.ParcelFileDescriptor
import android.util.Log
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.SemanticsNodeInteractionCollection
import androidx.compose.ui.test.SemanticsNodeInteractionsProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.hasText
import androidx.compose.ui.semantics.SemanticsNode
import androidx.annotation.StringRes
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import androidx.test.platform.app.InstrumentationRegistry
import dagger.hilt.android.EntryPointAccessors
import kotlinx.coroutines.runBlocking
import org.llamenos.hotline.LlamenosApp
import org.llamenos.hotline.di.ActiveHubEntryPoint
import org.llamenos.hotline.di.CryptoEntryPoint
import org.llamenos.hotline.di.DeviceRegistrationEntryPoint
import org.llamenos.hotline.di.HubChainEntryPoint
import org.llamenos.hotline.helpers.SimulationClient
import org.llamenos.hotline.hub.HubChainService

/**
 * Base class for UI step definitions.
 *
 * Implements [SemanticsNodeInteractionsProvider] by delegating to the shared
 * [ComposeRuleHolder], so step definitions can call `onNodeWithTag(...)` etc.
 * directly without going through the holder.
 */
abstract class BaseSteps : SemanticsNodeInteractionsProvider {

    val composeRuleHolder get() = ComposeRuleHolder.current
    val activityScenarioHolder get() = composeRuleHolder.activityScenarioHolder
    val composeRule get() = composeRuleHolder.composeRule

    override fun onAllNodes(
        matcher: SemanticsMatcher,
        useUnmergedTree: Boolean,
    ): SemanticsNodeInteractionCollection =
        composeRuleHolder.composeRule.onAllNodes(matcher, useUnmergedTree)

    override fun onNode(
        matcher: SemanticsMatcher,
        useUnmergedTree: Boolean,
    ): SemanticsNodeInteraction =
        composeRuleHolder.composeRule.onNode(matcher, useUnmergedTree)

    // ---- Shared utility methods ----

    /**
     * Enter a PIN by tapping pin-N buttons sequentially.
     */
    protected fun enterPin(pin: String) {
        for (digit in pin.toList()) {
            clickTag("pin-$digit")
        }
    }

    /**
     * Complete the full auth flow: create identity -> confirm backup -> PIN 123456 -> confirm 123456.
     * After this, the app is on the dashboard.
     *
     * Handles two cases:
     * 1. Fresh install → login screen → create identity → onboarding → PIN setup → dashboard
     * 2. Returning user → PIN unlock screen → enter PIN → dashboard
     */
    protected fun navigateToMainScreen() {
        Log.d(TAG, "navigateToMainScreen: launching activity")
        activityScenarioHolder.launch()
        // Wait for either the login screen or PIN unlock screen (10s for Activity startup + animation)
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodesWithTag("create-identity").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("pin-pad").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("dashboard-title").fetchSemanticsNodes().isNotEmpty()
        }
        // Check which screen appeared
        val hasDashboard = composeRule.onAllNodesWithTag("dashboard-title").fetchSemanticsNodes().isNotEmpty()
        if (hasDashboard) {
            Log.d(TAG, "navigateToMainScreen: already on dashboard")
            return
        }
        val hasLogin = composeRule.onAllNodesWithTag("create-identity").fetchSemanticsNodes().isNotEmpty()
        Log.d(TAG, "navigateToMainScreen: hasLogin=$hasLogin")
        if (hasLogin) {
            // Fresh install flow — enter hub URL before creating identity
            val hubUrlNodes = composeRule.onAllNodesWithTag("hub-url-input").fetchSemanticsNodes()
            if (hubUrlNodes.isNotEmpty()) {
                Log.d(TAG, "navigateToMainScreen: entering hub URL: $TEST_HUB_URL")
                typeIntoTag("hub-url-input", TEST_HUB_URL)
            }
            Log.d(TAG, "navigateToMainScreen: clicking create-identity")
            clickTag("create-identity")
            // v3 device key model: Login → PINSet directly (no Onboarding/confirm-backup step)
            Log.d(TAG, "navigateToMainScreen: waiting for pin-pad")
            waitForNode("pin-pad", timeoutMillis = 10_000)
            Log.d(TAG, "navigateToMainScreen: entering PIN (first)")
            enterPin("12345678")
            Log.d(TAG, "navigateToMainScreen: entering PIN (confirm)")
            enterPin("12345678")
            Log.d(TAG, "navigateToMainScreen: PIN entry complete, waiting for dashboard")
        } else {
            // Returning user — enter PIN to unlock
            Log.d(TAG, "navigateToMainScreen: returning user, entering PIN")
            enterPin("12345678")
        }
        // With test-kdf feature flag, Argon2id uses fast params (8KB, 1 iter, 1 lane)
        // so key generation completes in <1s even on CI emulators. 15s covers navigation.
        waitForNode("dashboard-title", timeoutMillis = 15_000)
        onNodeWithTag("dashboard-title").assertIsDisplayed()
    }

    /**
     * Register the app's current identity with the test backend as an admin.
     *
     * [navigateToMainScreen] only creates a local device identity; until the
     * backend knows its signing pubkey every signed request is rejected with 401.
     * Fails the step if promotion does not succeed — a scenario that silently
     * runs as an unregistered user asserts nothing about the server.
     */
    protected fun promoteCurrentIdentityToAdmin() {
        val pubkey = checkNotNull(
            EntryPointAccessors.fromApplication(LlamenosApp.instance, CryptoEntryPoint::class.java)
                .cryptoService().signingPubkeyHex,
        ) { "No device identity to promote — navigateToMainScreen() must run first" }
        val result = SimulationClient.promoteToAdmin(pubkey)
        check(result.ok) { "test-promote-admin failed for ${pubkey.take(16)}…: ${result.error ?: result.detail}" }
        Log.d(TAG, "Promoted ${pubkey.take(16)}… to admin")
        verifyScenarioHubAsThisIdentity()
    }

    /**
     * Have the app verify the scenario hub's chain as the identity the server now knows, through
     * its own [HubChainService], and return once the keyring holds the answer (#4016).
     *
     * Every verification before promotion is refused: the app's first one runs as the main
     * screen composes, before the server knows the identity. Left alone, the first one that
     * succeeds lands whenever something next asks for it — the hub-keys doorbell a seed's chain
     * links ring, an admin-job pass — and its answer changes the screen. This identity holds no
     * reader-group epoch in the scenario hub (the harness founds it with no purpose groups, and
     * the identity is not a member of its chain), so the "waiting for an admin" banner appears.
     * It is drawn in the dashboard's scrolling content, below the connection card (#4025).
     * Arriving mid-step, it moves every card below it, so a card that had just been scrolled to
     * the bottom edge left the view and the click that followed landed on nothing.
     *
     * The banner is the right state for this identity; what was wrong is that it arrived at a
     * moment no step chose. Verifying here puts it before the scenario acts; a later
     * verification reads the same epochs and leaves the screen as it is.
     */
    private fun verifyScenarioHubAsThisIdentity() {
        val hubId = ScenarioHooks.currentHubId
        check(hubId.isNotEmpty()) { "No scenario hub — ScenarioHooks.createScenarioHub() must run first" }
        val hubChain = EntryPointAccessors.fromApplication(LlamenosApp.instance, HubChainEntryPoint::class.java)
            .hubChainService()
        // reload, not load: a verification still in flight from before promotion is refused.
        val status = runBlocking { hubChain.reload(hubId) }
        check(status is HubChainService.Status.Verified) { "The app could not verify hub $hubId's chain after promotion: $status" }
        check(hubId in hubChain.groupKeys.heldEpochs.value) { "Hub $hubId's chain verified but the keyring did not load it" }
        // The banner the answer shows is composed before the next step looks at the screen.
        composeRule.waitForIdle()
    }

    /**
     * [promoteCurrentIdentityToAdmin], then have the dashboard on screen load again as that
     * identity and wait until it has.
     *
     * The dashboard's first load starts the moment the PIN is confirmed, which is before the
     * identity can be known to the server (its keys are made by that PIN), so it is refused as
     * `unregistered_pubkey` and ends with the error card up. A person who registers and then
     * pulls to refresh gets the same recovery; this does that through the app's own refresh
     * signal ([org.llamenos.hotline.hub.ActiveHubState.triggerRefresh]) and returns once the
     * answer is in, so what the scenario sees next is the registered identity's dashboard, not
     * whichever of the two loads finished last.
     */
    protected fun promoteCurrentIdentityToAdminAndReloadDashboard() {
        promoteCurrentIdentityToAdmin()
        val hubState = EntryPointAccessors.fromApplication(LlamenosApp.instance, ActiveHubEntryPoint::class.java)
            .activeHubState()
        runBlocking { hubState.triggerRefresh() }
        // The refresh is picked up on the main thread: let it start before asking whether it is done.
        composeRule.waitForIdle()
        awaitDashboardLoaded()
    }

    /**
     * Wait until the dashboard on screen (if any) is not loading. The pull-to-refresh area
     * carries a state description for as long as a load is under way.
     */
    protected fun awaitDashboardLoaded(timeoutMillis: Long = 15_000) {
        val loading = hasTestTag("dashboard-pull-refresh") and
            SemanticsMatcher.keyIsDefined(SemanticsProperties.StateDescription)
        try {
            composeRule.waitUntil(timeoutMillis) { composeRule.onAllNodes(loading).fetchSemanticsNodes().isEmpty() }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("The dashboard was still loading after ${timeoutMillis}ms. On screen: ${tagsOnScreen()}", e)
        }
    }

    /**
     * Give the app's (promoted) identity the standing an admin who invites into
     * [hubId] has in the product (#3142): the app signs an invite with this device,
     * naming its user-chain head, and the crate accepts it only from an inviter who
     * holds `invites:create` and every invited bundle in the hub's chain. A
     * promotion writes neither — it is a database role, not a chain grant.
     *
     * - The user chain: the app initialises it itself once the server knows the
     *   identity (`DeviceRegistrationManager.ensureIdentity`, on redemption or
     *   unlock). Promotion is that moment here, so run the app's own code for it.
     * - The chain grant: `role-hub-admin`, signed by the hub's founder, as a real
     *   hub admin holds it.
     */
    protected fun makeCurrentIdentityAnInvitingHubAdmin(hubId: String) {
        val registration = EntryPointAccessors
            .fromApplication(LlamenosApp.instance, DeviceRegistrationEntryPoint::class.java)
            .deviceRegistrationManager()
        // On the test thread, not the main one: both are network calls.
        runBlocking {
            registration.register()
                .getOrElse { throw AssertionError("The device could not register its keys", it) }
            registration.ensureIdentity()
                .getOrElse { throw AssertionError("The device could not initialise its user sigchain", it) }
        }
        val pubkey = checkNotNull(
            EntryPointAccessors.fromApplication(LlamenosApp.instance, CryptoEntryPoint::class.java)
                .cryptoService().signingPubkeyHex,
        ) { "No device identity — navigateToMainScreen() must run first" }
        SimulationClient.addHubMember(pubkey, hubId, listOf("role-hub-admin"))
        Log.d(TAG, "${pubkey.take(16)}… holds role-hub-admin in $hubId's chain")
    }

    /**
     * Navigate to a bottom nav tab by its test tag.
     * Uses Espresso back press to dismiss any open dialogs/screens first if needed.
     * Fails the step, naming the tab, if it cannot be clicked even then: a step that
     * goes on from here runs against whatever screen was showing.
     */
    protected fun navigateToTab(tabTag: String) {
        try {
            onNodeWithTag(tabTag).performClick()
        } catch (first: Throwable) {
            // Bottom nav may be hidden (in admin screen or dialog) — press back first
            androidx.test.espresso.Espresso.pressBack()
            composeRule.waitForIdle()
            try {
                onNodeWithTag(tabTag).performClick()
            } catch (second: Throwable) {
                throw AssertionError(
                    "Bottom-nav tab '$tabTag' could not be clicked, even after pressing back. " +
                        "On screen: ${tagsOnScreen()}",
                    second.apply { addSuppressed(first) },
                )
            }
        }
        composeRule.waitForIdle()
    }

    /**
     * Wait for a node with the given tag to appear in the Compose tree.
     * Handles animation delays and Activity startup timing.
     */
    protected fun waitForNode(tag: String, timeoutMillis: Long = 5000) {
        try {
            composeRule.waitUntil(timeoutMillis) {
                composeRule.onAllNodesWithTag(tag)
                    .fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("No node tagged '$tag' appeared within ${timeoutMillis}ms. On screen: ${tagsOnScreen()}", e)
        }
    }

    /**
     * Bring the node tagged [tag] into view and return it, or fail the step naming it.
     *
     * A node exists in the semantics tree whether or not it is on screen, but a click or a
     * text input is injected at the node's centre: on CI's 320x640 emulator anything past the
     * edge of a scrolling container is hit at a point where nothing is, and the step carries on
     * against the screen it was on. So the node is scrolled to first. When no scrollable
     * ancestor can do it, the node is acted on only if it is already on screen; otherwise this
     * throws, because acting on it would land on nothing.
     */
    protected fun scrollIntoView(tag: String, timeoutMillis: Long = 5_000): SemanticsNodeInteraction {
        waitForNode(tag, timeoutMillis)
        val node = onNodeWithTag(tag)
        var scrollFailure: Throwable? = null
        try {
            node.performScrollTo()
        } catch (e: Throwable) {
            scrollFailure = e
        }
        // Scrolling "succeeding" is not arrival: a scroll container that is itself taller than
        // the window reports a node inside it as in view while it sits past the screen edge.
        try {
            node.assertIsDisplayed()
        } catch (notDisplayed: Throwable) {
            throw AssertionError(
                "'$tag' is not on screen" +
                    (if (scrollFailure != null) " and could not be scrolled into view" else " even after scrolling to it") +
                    ". On screen: ${tagsOnScreen()}",
                scrollFailure?.apply { addSuppressed(notDisplayed) } ?: notDisplayed,
            )
        }
        return node
    }

    // ---- Admin Shifts tab ----

    /** Wait until the Shifts tab has read the schedule: a list or the empty state, not a spinner. */
    protected fun awaitAdminShiftsRead() {
        awaitAnyTag("admin-shifts-list", "admin-shifts-empty", timeoutMillis = 10_000)
    }

    /**
     * Leave the Shifts tab and come back, which reads it again: what a person does to see
     * something made elsewhere.
     */
    protected fun reshowAdminShiftsTab() {
        clickTag("admin-tab-volunteers")
        clickTag("admin-tab-shifts")
        awaitAdminShiftsRead()
    }

    /** Ids of the shift cards composed on the Shifts tab. */
    protected fun shiftCardIds(): List<String> =
        composeRule.onAllNodes(hasTestTagPrefix("shift-card-")).fetchSemanticsNodes()
            .map { it.config[SemanticsProperties.TestTag].removePrefix("shift-card-") }

    /** The text of the node tagged [tag] inside a card, whose semantics the card otherwise merges. */
    protected fun textInCard(tag: String): String? =
        composeRule.onAllNodes(hasTestTag(tag), useUnmergedTree = true).fetchSemanticsNodes().firstOrNull()
            ?.config?.getOrNull(SemanticsProperties.Text)?.joinToString("") { it.text }

    /**
     * A shift that exists before the admin acts on it: created on the server in the scenario's
     * hub with this identity on its roster, then read by the Shifts tab on screen. Returns its id.
     */
    protected fun seedShiftOnShiftsTab(): String {
        awaitAdminShiftsRead()
        val before = shiftCardIds().toSet()
        val pubkey = checkNotNull(
            EntryPointAccessors.fromApplication(LlamenosApp.instance, CryptoEntryPoint::class.java)
                .cryptoService().signingPubkeyHex,
        ) { "No device identity — navigateToMainScreen() must run first" }
        val result = SimulationClient.createShift(pubkey, ScenarioHooks.currentHubId)
        check(result.ok) { "test-create-shift failed: ${result.error ?: result.detail}" }
        reshowAdminShiftsTab()
        waitForNode("admin-shifts-list")
        return (shiftCardIds() - before).singleOrNull()
            ?: throw AssertionError("The seeded shift is not the one new card. On screen: ${tagsOnScreen()}")
    }

    /**
     * Wait for the first of [tags] (in the order given) to appear and return it, or fail the step
     * naming all of them. For screens that carry one of several equivalent tags.
     */
    protected fun awaitAnyTag(vararg tags: String, timeoutMillis: Long = 5_000): String {
        require(tags.isNotEmpty()) { "awaitAnyTag needs at least one tag" }
        try {
            composeRule.waitUntil(timeoutMillis) { tags.any { tagExists(it) } }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "None of ${tags.joinToString { "'$it'" }} appeared within ${timeoutMillis}ms. On screen: ${tagsOnScreen()}",
                e,
            )
        }
        return tags.first { tagExists(it) }
    }

    /** Assert that the node tagged [tag], scrolled into view, is displayed. Fails naming [tag]. */
    protected fun assertTagDisplayed(tag: String, timeoutMillis: Long = 5_000) {
        scrollIntoView(tag, timeoutMillis).assertIsDisplayed()
    }

    /** Scroll the node tagged [tag] into view, click it and wait for the UI to settle. Fails naming [tag]. */
    protected fun clickTag(tag: String, timeoutMillis: Long = 5_000) {
        scrollIntoView(tag, timeoutMillis).performClick()
        composeRule.waitForIdle()
    }

    /**
     * Scroll the node tagged [tag] into view, optionally clear it, and type [text] into it.
     * Fails naming [tag] if it cannot be reached.
     */
    protected fun typeIntoTag(tag: String, text: String, clear: Boolean = false, timeoutMillis: Long = 5_000) {
        val node = scrollIntoView(tag, timeoutMillis)
        if (clear) node.performTextClearance()
        node.performTextInput(text)
        composeRule.waitForIdle()
    }

    /**
     * Click the first node whose tag starts with [prefix]. Fails naming the prefix if there is
     * none within [timeoutMillis] or the first one cannot be brought on screen.
     */
    protected fun clickFirstWithTagPrefix(prefix: String, timeoutMillis: Long = 5_000) {
        try {
            composeRule.waitUntil(timeoutMillis) {
                composeRule.onAllNodes(hasTestTagPrefix(prefix)).fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "No node tagged '$prefix…' appeared within ${timeoutMillis}ms. On screen: ${tagsOnScreen()}",
                e,
            )
        }
        val node = onAllNodes(hasTestTagPrefix(prefix)).onFirst()
        try {
            node.performScrollTo()
        } catch (scrollFailure: Throwable) {
            try {
                node.assertIsDisplayed()
            } catch (notDisplayed: Throwable) {
                throw AssertionError(
                    "The first '$prefix…' node is not on screen and could not be scrolled into view. " +
                        "On screen: ${tagsOnScreen()}",
                    scrollFailure.apply { addSuppressed(notDisplayed) },
                )
            }
        }
        node.performClick()
        composeRule.waitForIdle()
    }

    /** Wait up to [timeoutMillis] for a node tagged [tag]; returns whether one appeared. Does not fail the step. */
    protected fun awaitTag(tag: String, timeoutMillis: Long): Boolean = try {
        composeRule.waitUntil(timeoutMillis) { tagExists(tag) }
        true
    } catch (_: ComposeTimeoutException) {
        false
    }

    /**
     * Whether the lazy list tagged [listTag] holds an item showing [text] anywhere in it, scrolling
     * through the whole list to find out. A lazy list composes only what is on screen, so a node
     * lookup cannot say that an item is absent; this can. False when there is no such list.
     */
    protected fun listHasText(listTag: String, text: String): Boolean {
        if (!tagExists(listTag)) return false
        return try {
            composeRule.onNodeWithTag(listTag).performScrollToNode(hasText(text))
            true
        } catch (_: AssertionError) {
            false
        }
    }

    /**
     * Wait until the lazy list tagged [listTag] holds the item tagged [tag] and has scrolled to
     * it, for a list that is still receiving its items. Fails naming both if it never does.
     */
    protected fun awaitListHolds(listTag: String, tag: String, timeoutMillis: Long = 10_000) {
        waitForNode(listTag, timeoutMillis)
        var missing: AssertionError? = null
        try {
            composeRule.waitUntil(timeoutMillis) {
                try {
                    composeRule.onNodeWithTag(listTag).performScrollToNode(hasTestTag(tag))
                    tagExists(tag)
                } catch (e: AssertionError) {
                    missing = e
                    false
                }
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "List '$listTag' never held '$tag' within ${timeoutMillis}ms. On screen: ${tagsOnScreen()}",
                missing ?: e,
            )
        }
    }

    /**
     * Click the node tagged [tag] inside the lazy list tagged [listTag], with nothing on top of it.
     *
     * A floating action button sits over the bottom of such a list. `performScrollToNode` does
     * nothing for an item that is already composed, so a trailing icon button of the last item can
     * stay beneath the FAB, and a click is injected at the node's centre: it lands on the FAB, not
     * on the button. So when another clickable node covers the target, the list is scrolled to its
     * end, where the list's [org.llamenos.hotline.ui.components.FabClearance] leaves the last item
     * above the button. If something still covers it, this fails naming the target and what covers it.
     * Fails naming [tag] if it is not in the list.
     */
    protected fun clickTagInList(listTag: String, tag: String, timeoutMillis: Long = 5_000) {
        waitForNode(listTag, timeoutMillis)
        try {
            composeRule.onNodeWithTag(listTag).performScrollToNode(hasTestTag(tag))
        } catch (e: AssertionError) {
            throw AssertionError("List '$listTag' has no item holding '$tag'. On screen: ${tagsOnScreen()}", e)
        }
        if (coveredBy(tag) != null) {
            val rows = composeRule.onNodeWithTag(listTag).fetchSemanticsNode()
                .config.getOrNull(SemanticsProperties.CollectionInfo)?.rowCount ?: 0
            if (rows > 0) composeRule.onNodeWithTag(listTag).performScrollToIndex(rows - 1)
            composeRule.waitForIdle()
        }
        val cover = coveredBy(tag)
        check(cover == null) { "'$tag' is covered by $cover, so a click on it would land there. On screen: ${tagsOnScreen()}" }
        clickTag(tag, timeoutMillis)
    }

    /**
     * Describe a clickable node that sits over the centre of the node tagged [tag] (and is neither
     * one of its ancestors nor its descendants), or null if nothing does.
     */
    private fun coveredBy(tag: String): String? {
        val target = composeRule.onAllNodes(hasTestTag(tag), useUnmergedTree = true).fetchSemanticsNodes().first()
        val centre = target.boundsInRoot.center
        fun related(a: SemanticsNode, b: SemanticsNode): Boolean {
            var p: SemanticsNode? = a
            while (p != null) { if (p.id == b.id) return true; p = p.parent }
            return false
        }
        return composeRule.onAllNodes(hasClickAction(), useUnmergedTree = true).fetchSemanticsNodes()
            .firstOrNull { it.boundsInRoot.contains(centre) && !related(target, it) && !related(it, target) }
            ?.let { node ->
                node.config.getOrNull(SemanticsProperties.TestTag)?.let { "'$it'" }
                    ?: "an untagged clickable at ${node.boundsInRoot}"
            }
    }

    /**
     * Scroll the lazy list tagged [listTag] until an item with exactly [text] is composed, waiting
     * for the list to receive it. Lazy lists compose only what is on screen, so an item below the
     * fold does not exist for a plain node lookup. Fails naming the list and the text if it never appears.
     */
    protected fun assertListShowsText(listTag: String, text: String, timeoutMillis: Long = 10_000) {
        waitForNode(listTag, timeoutMillis)
        try {
            composeRule.waitUntil(timeoutMillis) { listHasText(listTag, text) }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "List '$listTag' has no item with text '$text' after scrolling through it for ${timeoutMillis}ms. On screen: ${tagsOnScreen()}",
                e,
            )
        }
    }

    /** Wait for a node whose tag starts with [prefix]; fails the step naming the prefix if none appears. */
    protected fun awaitTagPrefix(prefix: String, timeoutMillis: Long = 5_000) {
        try {
            composeRule.waitUntil(timeoutMillis) {
                composeRule.onAllNodes(hasTestTagPrefix(prefix)).fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "No node tagged '$prefix…' appeared within ${timeoutMillis}ms. On screen: ${tagsOnScreen()}",
                e,
            )
        }
    }

    /**
     * Assert that [block] fails with a [T]. Any other failure propagates; no failure at all fails
     * the step saying [what] was not refused.
     */
    protected inline fun <reified T : Throwable> assertRefused(what: String, block: () -> Unit) {
        try {
            block()
        } catch (e: Throwable) {
            if (e is T) return
            throw e
        }
        throw AssertionError("$what was not refused with ${T::class.java.simpleName}")
    }

    /**
     * A real touch swipe down the node tagged [tag] (`input swipe`: a Compose-injected swipe
     * never started a pull-to-refresh), returning once the finger has lifted.
     */
    protected fun swipeDownOver(tag: String) {
        waitForNode(tag)
        val node = onNodeWithTag(tag).fetchSemanticsNode()
        val x = (node.positionOnScreen.x + node.size.width / 2).toInt()
        val fromY = (node.positionOnScreen.y + node.size.height * 0.2f).toInt()
        val toY = (node.positionOnScreen.y + node.size.height * 0.8f).toInt()
        val swipe = InstrumentationRegistry.getInstrumentation().uiAutomation
            .executeShellCommand("input swipe $x $fromY $x $toY 600")
        // Reading to EOF waits for the gesture to finish.
        ParcelFileDescriptor.AutoCloseInputStream(swipe).use { it.readBytes() }
        composeRule.waitForIdle()
    }

    /** The app's own string [id], in the language it is showing: what a screen reads when it shows that text. */
    protected fun appString(@StringRes id: Int): String =
        InstrumentationRegistry.getInstrumentation().targetContext.getString(id)

    /**
     * The text node [tag] shows now, scrolled into view first. Fails naming [tag] if it is not
     * there or carries no text.
     */
    protected fun displayedText(tag: String): String {
        val node = scrollIntoView(tag).fetchSemanticsNode()
        val texts = node.config.getOrNull(SemanticsProperties.Text)
            ?: throw AssertionError("'$tag' shows no text. On screen: ${tagsOnScreen()}")
        return texts.joinToString("") { it.text }
    }

    /** True if a node tagged [tag] is in the semantics tree right now (displayed or not). Never waits. */
    protected fun tagExists(tag: String): Boolean =
        composeRule.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()

    /**
     * Click the first node showing exactly [text] (case-insensitive), scrolled into view first.
     * Fails naming [text] if no such node appears within [timeoutMillis].
     */
    protected fun clickText(text: String, timeoutMillis: Long = 5_000) {
        try {
            composeRule.waitUntil(timeoutMillis) {
                composeRule.onAllNodesWithText(text, ignoreCase = true).fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "No node showing '$text' appeared within ${timeoutMillis}ms. On screen: ${tagsOnScreen()}",
                e,
            )
        }
        val node = composeRule.onAllNodesWithText(text, ignoreCase = true).onFirst()
        try {
            node.performScrollTo()
        } catch (scrollFailure: Throwable) {
            try {
                node.assertIsDisplayed()
            } catch (notDisplayed: Throwable) {
                throw AssertionError(
                    "'$text' is not on screen and could not be scrolled into view. On screen: ${tagsOnScreen()}",
                    scrollFailure.apply { addSuppressed(notDisplayed) },
                )
            }
        }
        node.performClick()
        composeRule.waitForIdle()
    }

    /**
     * Click whichever of [tags] is present first (in the order given); when none is, click the
     * node showing [fallbackText]. Waits for either to appear and fails naming all of them.
     */
    protected fun clickFirstOf(tags: List<String>, fallbackText: String? = null, timeoutMillis: Long = 5_000) {
        fun present(): String? = tags.firstOrNull { tagExists(it) }
        fun textPresent() = fallbackText != null &&
            composeRule.onAllNodesWithText(fallbackText, ignoreCase = true).fetchSemanticsNodes().isNotEmpty()
        try {
            composeRule.waitUntil(timeoutMillis) { present() != null || textPresent() }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "Nothing to click within ${timeoutMillis}ms: none of the tags ${tags.joinToString { "'$it'" }}" +
                    (fallbackText?.let { " and no node showing '$it'" } ?: "") +
                    ". On screen: ${tagsOnScreen()}",
                e,
            )
        }
        val tag = present()
        if (tag != null) clickTag(tag) else clickText(checkNotNull(fallbackText))
    }

    /**
     * Click [buttonText] inside the dialog that is showing. Fails if no dialog is, naming the button.
     */
    protected fun clickTextInDialog(buttonText: String, timeoutMillis: Long = 5_000) {
        try {
            composeRule.waitUntil(timeoutMillis) {
                composeRule.onAllNodes(isDialog()).fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "No dialog is showing, so '$buttonText' cannot be clicked in it. On screen: ${tagsOnScreen()}",
                e,
            )
        }
        clickText(buttonText, timeoutMillis)
    }

    /**
     * Assert that at least one node carrying any of [tags] becomes displayed
     * within [timeoutMillis]. Fails the step with the full list of tags it
     * looked for otherwise.
     *
     * This is an assertion: it throws. Use [isAnyTagDisplayed] only where a
     * step genuinely branches on which of several UI states is showing.
     */
    protected fun assertAnyTagDisplayed(vararg tags: String, timeoutMillis: Long = 5_000) {
        require(tags.isNotEmpty()) { "assertAnyTagDisplayed needs at least one tag" }
        try {
            composeRule.waitUntil(timeoutMillis) { isAnyTagDisplayed(*tags) }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "None of the expected tags was displayed within ${timeoutMillis}ms: " +
                    tags.joinToString(", ") { "'$it'" } +
                    ". On screen instead: ${tagsOnScreen()}",
                e,
            )
        }
    }

    /**
     * Predicate: true if some node showing [text] (case-insensitive) is displayed right now.
     * Does not wait and never fails the step — use it inside a `waitUntil`.
     */
    protected fun isTextDisplayed(text: String): Boolean {
        val nodes = composeRule.onAllNodesWithText(text, ignoreCase = true)
        val count = runCatching { nodes.fetchSemanticsNodes().size }.getOrDefault(0)
        return (0 until count).any { index -> runCatching { nodes[index].assertIsDisplayed() }.isSuccess }
    }

    /**
     * The text shown by the node tagged [tag], read from the merged tree, so a button's label (a child
     * Text) counts. Does not wait: call it after the node is known to exist.
     */
    protected fun mergedTextOf(tag: String): String {
        val node = onNodeWithTag(tag).fetchSemanticsNode()
        return checkNotNull(node.config.getOrNull(SemanticsProperties.Text)) { "'$tag' shows no text" }
            .joinToString(" ") { it.text }
    }

    /** Every test tag in the semantics tree right now — what a failed wait was actually looking at. */
    protected fun tagsOnScreen(): String = runCatching {
        composeRule
            .onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.TestTag), useUnmergedTree = true)
            .fetchSemanticsNodes()
            .map { it.config[SemanticsProperties.TestTag] }
            .distinct()
            .joinToString(", ") { "'$it'" }
            .ifEmpty { "(no tagged node)" }
    }.getOrElse { "(semantics tree unavailable: ${it.message})" }

    /**
     * Predicate: true if at least one node carrying any of [tags] is displayed
     * right now. Does not wait and never fails the step — callers must act on
     * the result.
     */
    protected fun isAnyTagDisplayed(vararg tags: String): Boolean = tags.any { tag ->
        val count = runCatching { onAllNodesWithTag(tag).fetchSemanticsNodes().size }.getOrDefault(0)
        (0 until count).any { index ->
            runCatching { onAllNodesWithTag(tag)[index].assertIsDisplayed() }.isSuccess
        }
    }

    /**
     * Expand a collapsible settings section if not already expanded.
     * Scrolls to the header, clicks it, then waits for the animation.
     */
    protected fun expandSettingsSection(sectionTag: String) {
        clickTag("$sectionTag-header")
    }

    /**
     * Matcher for the Switch inside a tagged SettingsToggleRow. The test tag
     * sits on the row, which has no click action of its own; the Switch child
     * carries it, and the row's semantics do not merge the child away.
     * Clicking the tagged row directly throws — which is how
     * "I toggle transcription on" silently never toggled anything (#1743).
     */
    protected fun switchInRowMatcher(rowTag: String) = hasClickAction() and
        hasAnyAncestor(hasTestTag(rowTag)) and
        SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Switch)

    /**
     * Wait until the Switch inside [rowTag] shows [checked]. Failing means the
     * screen never reflected the state the server reported — i.e. the settings
     * GET failed — so the message says that, not "tag not displayed".
     */
    protected fun awaitSwitchState(rowTag: String, checked: Boolean, timeoutMillis: Long = 10_000) {
        val expected = if (checked) ToggleableState.On else ToggleableState.Off
        try {
            composeRule.waitUntil(timeoutMillis) {
                composeRule.onAllNodes(switchInRowMatcher(rowTag)).fetchSemanticsNodes()
                    .firstOrNull()
                    ?.config?.get(SemanticsProperties.ToggleableState) == expected
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "'$rowTag' never showed state $expected — the screen did not load the server's value",
                e,
            )
        }
    }

    protected fun clickSwitchInRow(rowTag: String) {
        waitForNode(rowTag, timeoutMillis = 10_000)
        onNodeWithTag(rowTag).performScrollTo()
        onNode(switchInRowMatcher(rowTag)).performClick()
        composeRule.waitForIdle()
    }

    /**
     * Navigate to a dashboard card by its test tag.
     * Navigates: Dashboard tab → Wait for card → Scroll to card → Click.
     *
     * Waits for the card node to exist in the semantics tree before
     * attempting scroll/click. On CI emulators the dashboard Column may
     * take time to fully lay out (especially with PullToRefreshBox wrapping
     * a verticalScroll Column). Without this wait, performScrollTo() can
     * throw before the node is available, and the silently-swallowed error
     * causes downstream waitUntil timeouts (the actual CI failure mode).
     */
    protected fun navigateViaDashboardCard(cardTag: String) {
        navigateToTab(NAV_DASHBOARD)
        // The dashboard uses a Column with verticalScroll — all nodes exist from the start, but
        // on slow CI emulators layout may take a frame or two, and the card may sit below the
        // fold of CI's 320x640 screen. clickTag waits for it, scrolls to it, and fails naming it.
        clickTag(cardTag, timeoutMillis = 15_000)
    }

    /**
     * Navigate to a specific admin tab by name.
     * Navigates: Settings tab → Admin card → Target tab.
     * Fails the step, naming the target, at whichever of the three it cannot reach.
     */
    protected fun navigateToAdminTab(tabName: String) {
        val tabTag = when (tabName.lowercase()) {
            "volunteers" -> "admin-tab-volunteers"
            "bans", "ban list" -> "admin-tab-bans"
            "audit", "audit log" -> "admin-tab-audit"
            "invites" -> "admin-tab-invites"
            "fields", "custom fields" -> "admin-tab-fields"
            "shifts", "shift schedule" -> "admin-tab-shifts"
            "settings" -> "admin-tab-settings"
            else -> tabName.lowercase().replace(" ", "-")
        }
        // Already on the admin screen (a scenario that opened it earlier): go straight to the tab.
        if (!isAnyTagDisplayed("admin-tabs")) {
            navigateToTab(NAV_SETTINGS)
            clickTag("settings-admin-card")
            waitForNode("admin-tabs")
        }
        // The admin tabs sit in a horizontal ScrollableTabRow. A tab's node exists in the
        // semantics tree whether or not it is on screen, but a click is injected at the
        // node's centre: on a narrow screen (the CI emulator is 320dp wide) the later tabs
        // are past the edge, and a click there lands on nothing. A person scrolls the row
        // first, so the step does too — scrollIntoView scrolls along whichever axis the
        // enclosing container scrolls on, and fails naming the tab if it cannot.
        clickTag(tabTag)
    }

    companion object {
        private const val TAG = "BaseSteps"

        /**
         * Hub URL for the test backend.
         *
         * Configurable via instrumentation argument `testHubUrl`:
         *   adb shell am instrument -e testHubUrl http://10.0.2.2:3001 ...
         *
         * Defaults to the emulator's host loopback alias, 10.0.2.2; CI passes
         * per-shard ports. A physical device uses `adb reverse` or a
         * `testHubUrl` pointing at your own dev server.
         */
        val TEST_HUB_URL: String by lazy {
            val args = InstrumentationRegistry.getArguments()
            args.getString("testHubUrl", "http://10.0.2.2:3000")
        }

        // Well-known bottom navigation tab test tags
        const val NAV_DASHBOARD = "nav-dashboard"
        const val NAV_NOTES = "nav-notes"
        const val NAV_CONVERSATIONS = "nav-conversations"
        const val NAV_SHIFTS = "nav-shifts"
        const val NAV_SETTINGS = "nav-settings"

        /**
         * Matcher for nodes whose testTag starts with the given prefix.
         */
        fun hasTestTagPrefix(prefix: String) = SemanticsMatcher("testTag starts with '$prefix'") { node ->
            if (SemanticsProperties.TestTag in node.config) {
                node.config[SemanticsProperties.TestTag].startsWith(prefix)
            } else {
                false
            }
        }
    }
}

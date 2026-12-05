package org.llamenos.hotline.ui.notes

import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.MountedRoutes
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedRoutes.Route
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.telephony.CallRef
import org.llamenos.hotline.telephony.EndedCallHold
import java.time.Instant

/**
 * The calls the note editor offers (#3474). A note needs a call, and the Notes tab opens the
 * editor with none; the picker is built from the calls the app holds plus, by permission,
 * the hub's active calls and history — the same sources iOS `NoteCallChoicesViewModel` reads.
 *
 * The fake server mounts the routes the worker mounts (`apps/worker/routes/calls.ts`,
 * `hubs.ts`, `auth.ts`) and 404s everything else.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class NoteCallChoicesViewModelTest {

    private val me = "ab".repeat(32)
    private val colleague = "cd".repeat(32)

    private var permissions = listOf<String>()
    private var memberHubs = listOf("hub-a", "hub-b")
    private lateinit var routes: MountedRoutes
    private lateinit var server: MountedServer
    private lateinit var hold: EndedCallHold

    private fun hubJson(id: String) =
        """{"id":"$id","name":"$id","slug":"$id","status":"active","timezone":"UTC","createdBy":"admin",
        |"createdAt":"2026-09-01T00:00:00Z","updatedAt":"2026-09-01T00:00:00Z"}""".trimMargin()

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        hold = EndedCallHold()
        routes = MountedRoutes(
            Route("GET", "/api/hubs") { json("""{"hubs":[${memberHubs.joinToString(",") { hubJson(it) }}]}""") },
            Route("GET", "/api/auth/me") {
                json(
                    """{"pubkey":"$me","roles":["role-volunteer"],"permissions":${permissions.joinToString(",", "[", "]") { "\"$it\"" }},
                    |"primaryRole":null,"name":"Sam","phone":"+15551234567","transcriptionEnabled":false,
                    |"spokenLanguages":["en"],"uiLanguage":"en","profileCompleted":true,"onBreak":false,
                    |"callPreference":"phone","webauthnRequired":false,"webauthnRegistered":false,
                    |"serverEventKeys":[],"eventKeyEpoch":20000,"eventKeyEpochDuration":86400}""".trimMargin(),
                )
            },
            Route("GET", "/api/hubs/:hubId/calls/active") {
                json(
                    """{"calls":[
                    |{"id":"active-own","answeredBy":"$me","startedAt":"2026-12-05T10:00:00.000Z","status":"in-progress"},
                    |{"id":"active-colleague","answeredBy":"$colleague","startedAt":"2026-12-05T09:00:00.000Z","status":"in-progress"},
                    |{"id":"active-ringing","startedAt":"2026-12-05T10:30:00.000Z","status":"ringing"}]}""".trimMargin(),
                )
            },
            Route("GET", "/api/hubs/:hubId/calls/history") {
                json(
                    """{"access":{"scope":"all"},"page":1,"limit":50,"total":2,"calls":[
                    |{"id":"hist-answered","startedAt":"2026-12-04T10:00:00.000Z","status":"completed"},
                    |{"id":"hist-missed","startedAt":"2026-12-03T10:00:00.000Z","status":"unanswered"}]}""".trimMargin(),
                )
            },
        )
        server = MountedServer(routes, activeHub = "hub-a")
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        server.shutdown()
    }

    private fun viewModel(): NoteCallChoicesViewModel {
        val crypto = mockk<CryptoService>(relaxed = true)
        every { crypto.signingPubkeyHex } returns me
        return NoteCallChoicesViewModel(server.apiService, hold, crypto)
    }

    private fun NoteCallChoicesViewModel.ids() = uiState.value.choices.map { it.id }

    @Test
    fun `an active call and a held ended call are offered, the ended one first and tagged as ended`() {
        permissions = listOf("calls:read-active")
        hold.hold(CallRef("ended-1", "hub-a", startedAt = "2026-12-05T08:00:00.000Z"))
        val vm = viewModel()

        vm.load(preselected = null)

        // The colleague's call and the ringing one nobody answered are not this volunteer's.
        assertEquals(listOf("ended-1", "active-own"), vm.ids())
        val ended = vm.uiState.value.choices.first()
        assertEquals(NoteCallPhase.Ended, ended.phase)
        assertEquals("hub-a", ended.hubId)
        assertEquals(Instant.parse("2026-12-05T08:00:00Z"), ended.startedAt)
        val active = vm.uiState.value.choices.last()
        assertEquals(NoteCallPhase.InProgress, active.phase)
        assertEquals(Instant.parse("2026-12-05T10:00:00Z"), active.startedAt)
        assertFalse(vm.uiState.value.isLoading)
    }

    @Test
    fun `calls of a hub the user does not belong to are not offered`() {
        permissions = listOf("calls:read-active", "calls:read-history")
        memberHubs = listOf("hub-a")
        hold.hold(CallRef("ended-elsewhere", "hub-x"))
        val vm = viewModel()

        vm.load(preselected = CallRef("preselected-elsewhere", "hub-x"))

        assertFalse("ended-elsewhere" in vm.ids())
        assertFalse("preselected-elsewhere" in vm.ids())
        assertTrue(vm.uiState.value.choices.all { it.hubId == "hub-a" })
        // Nothing was listed from the hub the user is not in.
        assertTrue(routes.seen().none { it.contains("/hub-x/") })
    }

    @Test
    fun `history is offered only to a user who may read it`() {
        permissions = listOf("calls:read-active")
        val without = viewModel()
        without.load(preselected = null)
        assertEquals(listOf("active-own"), without.ids())
        assertTrue(routes.seen().none { it.endsWith("/calls/history") })

        permissions = listOf("calls:*")
        val with = viewModel()
        with.load(preselected = null)

        // A history reader sees the hub's calls, not only their own.
        assertEquals(
            listOf("active-ringing", "active-own", "active-colleague", "hist-answered", "hist-missed"),
            with.ids(),
        )
        val byId = with.uiState.value.choices.associateBy { it.id }
        assertEquals(NoteCallPhase.Ringing, byId.getValue("active-ringing").phase)
        assertEquals(NoteCallPhase.Answered, byId.getValue("hist-answered").phase)
        assertEquals(NoteCallPhase.Missed, byId.getValue("hist-missed").phase)
        assertTrue(routes.seen().any { it.endsWith("/calls/history") })
    }

    @Test
    fun `a call the editor was opened on is offered first, filed to its own hub`() {
        permissions = emptyList()
        val vm = viewModel()

        vm.load(preselected = CallRef("opened-on", "hub-b"))

        assertEquals(listOf("opened-on"), vm.ids())
        assertEquals("hub-b", vm.uiState.value.choices.single().hubId)
        // Without a permission to list calls, the hub's calls are not asked for.
        assertTrue(routes.seen().none { it.contains("/calls/") })
    }

    @Test
    fun `a call handed over by id from call history takes its state from the history`() {
        permissions = listOf("calls:read-history")
        val vm = viewModel()

        vm.load(preselected = CallRef("hist-missed", hubId = ""))

        val first = vm.uiState.value.choices.first()
        assertEquals("hist-missed", first.id)
        assertEquals("hub-a", first.hubId)
        assertEquals(NoteCallPhase.Missed, first.phase)
        assertEquals(1, vm.ids().count { it == "hist-missed" })
    }

    @Test
    fun `with no calls at all the picker is empty and not loading`() {
        permissions = listOf("calls:read-active", "calls:read-history")
        server.shutdown()
        routes = MountedRoutes(
            Route("GET", "/api/hubs") { json("""{"hubs":[${hubJson("hub-a")}]}""") },
            Route("GET", "/api/auth/me") { json("""{"permissions":[]}""", 500) },
        )
        server = MountedServer(routes, activeHub = "hub-a")
        val vm = viewModel()

        vm.load(preselected = null)

        assertTrue(vm.uiState.value.choices.isEmpty())
        assertFalse(vm.uiState.value.isLoading)
        // The permissions could not be read: say so, never offer a hub's calls unasked.
        assertTrue(vm.uiState.value.loadFailed)
    }
}

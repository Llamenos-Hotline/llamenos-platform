package org.llamenos.hotline.ui.admin

import androidx.lifecycle.SavedStateHandle
import io.mockk.coEvery
import io.mockk.mockk
import org.llamenos.hotline.api.SessionState
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.EncryptedCase
import org.llamenos.hotline.crypto.NoAdminReaderException
import org.llamenos.hotline.crypto.OpenedBanReason
import org.llamenos.protocol.RecipientEnvelope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.MountedRoutes
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedRoutes.Route
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.model.id
import org.llamenos.hotline.hub.InviteSigner
import org.llamenos.hotline.hub.SignedInviteFields
import org.llamenos.protocol.ChainHead
import org.llamenos.protocol.InviterSignature
import org.llamenos.protocol.InviteAnchor

/**
 * The ban list and the custom-field editor (#1149, #1730), against a real
 * [org.llamenos.hotline.api.ApiService] and a stateful fake that answers **only** what the
 * worker mounts.
 *
 * Both screens used the `/api/admin` prefix, which carries only security-events and
 * devices/overview, so every load, add, remove and save was a 404:
 *
 *     GET    /api/admin/bans            -> 404      mounted: GET /api/hubs/:hubId/bans
 *     POST   /api/admin/bans            -> 404      mounted: POST /api/hubs/:hubId/bans
 *     DELETE /api/admin/bans/:id        -> 404      mounted: DELETE /api/hubs/:hubId/bans/:phoneHash
 *     POST   /api/admin/bans/bulk       -> 404      mounted: POST /api/hubs/:hubId/bans/bulk
 *     GET    /api/admin/custom-fields   -> 404      mounted: GET  /api/settings/custom-fields
 *     PUT    /api/admin/custom-fields   -> 404      mounted: PUT  /api/settings/custom-fields
 *
 * Fixing the path alone would still have lost every ban: the route takes `{ phone }` (E.164 —
 * it hashes the number itself) where the client sent `{ identifier }`, and unbans by the row's
 * `phoneHash` where the client sent the masked `phone`. The fake enforces both.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class AdminBansAndFieldsRoutesTest {

    private lateinit var server: MountedServer
    private lateinit var routes: MountedRoutes

    private val bans = mutableListOf<JsonObject>()
    private var fields: JsonArray = JsonArray(emptyList())
    private var saves = 0

    /** The server's keyed ban hash stands in as a stable 64-hex digest of the number; the response carries no digits of it. */
    private fun hashOf(phone: String) = "%064x".format(phone.filter { it.isDigit() }.toBigInteger())

    /** A ban row as the hub stores it: the reason, when there is one, is only ciphertext (#2191). */
    private fun ban(phone: String, encryptedReason: JsonElement?): JsonObject = Json.parseToJsonElement(
        """{"phoneHash":"${hashOf(phone)}",
        |"bannedBy":"${"aa".repeat(32)}","bannedAt":"2026-10-20T10:00:00.000Z"
        |${encryptedReason?.let { ""","encryptedReason":$it""" }.orEmpty()}}""".trimMargin(),
    ).jsonObject

    /** The one admin reader of the hub; a stand-in device key the sealed reason is addressed to. */
    private val adminReader = "ad".repeat(32)

    private fun hex(text: String) = text.encodeToByteArray().joinToString("") { "%02x".format(it) }

    private fun unhex(hex: String) = hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray().decodeToString()

    /**
     * The crate is native and not loaded in a unit test, so seal and open are a reversible stand-in:
     * the "ciphertext" is the hex of the text, which is never the text itself on the wire.
     */
    private val crypto: CryptoService = mockk<CryptoService>(relaxed = true).also { c ->
        coEvery { c.sealBanReason(any(), any()) } answers {
            EncryptedCase(
                ciphertextHex = hex(firstArg()),
                envelopes = secondArg<List<String>>().map { RecipientEnvelope(pubkey = it, enc = "e1".repeat(32), ct = "c1".repeat(48)) },
            )
        }
        coEvery { c.openBanReason(any(), any()) } answers { unhex(firstArg()) }
    }

    private var adminReaders: suspend () -> List<String> = { listOf(adminReader) }

    /** The hub each reader lookup named; null would mean "whichever hub is browsed by then". */
    private val readersAskedFor = mutableListOf<String?>()

    private val sessionState: SessionState = mockk<SessionState>().also { s ->
        coEvery { s.adminReaders(any(), any()) } coAnswers {
            readersAskedFor += secondArg<String?>()
            adminReaders()
        }
    }

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val e164 = Regex("^\\+[1-9]\\d{6,14}$")
        routes = MountedRoutes(
            Route("GET", "/api/hubs/:hubId/bans") { json("""{"bans":${JsonArray(bans)}}""") },
            Route("POST", "/api/hubs/:hubId/bans") { call ->
                val body = Json.parseToJsonElement(call.body).jsonObject
                val phone = body["phone"]?.jsonPrimitive?.content
                when {
                    // The body is strict: a plaintext `reason` is an unrecognised key (#2191).
                    (body.keys - setOf("phone", "encryptedReason")).isNotEmpty() ->
                        json("""{"error":"unrecognised keys"}""", 400)
                    phone == null || !e164.matches(phone) -> json("""{"error":"Invalid phone"}""", 400)
                    else -> {
                        val row = ban(phone, body["encryptedReason"])
                        bans += row
                        json("""{"ban":$row}""")
                    }
                }
            },
            Route("POST", "/api/hubs/:hubId/bans/bulk") { call ->
                val body = Json.parseToJsonElement(call.body).jsonObject
                val phones = body["phones"]?.jsonArray?.map { it.jsonPrimitive.content }.orEmpty()
                if ((body.keys - setOf("phones", "encryptedReason")).isNotEmpty() || phones.isEmpty() ||
                    phones.any { !e164.matches(it) }
                ) {
                    json("""{"error":"Invalid body"}""", 400)
                } else {
                    phones.forEach { bans += ban(it, body["encryptedReason"]) }
                    json("""{"count":${phones.size}}""")
                }
            },
            Route("DELETE", "/api/hubs/:hubId/bans/:phoneHash") { call ->
                bans.removeAll { it.getValue("phoneHash").jsonPrimitive.content == call.params["phoneHash"] }
                json("""{"ok":true}""")
            },
            // Read under the hub; written to the deployment's route from a fresh read of it.
            Route("GET", "/api/hubs/:hubId/settings/custom-fields") { json("""{"fields":$fields}""") },
            Route("GET", "/api/settings/custom-fields") { json("""{"fields":$fields}""") },
            Route("PUT", "/api/settings/custom-fields") { call ->
                saves++
                val body = Json.parseToJsonElement(call.body).jsonObject
                val sent = body["fields"]?.jsonArray
                val valid = sent != null && sent.all {
                    val f = it.jsonObject
                    "name" in f && "label" in f && "type" in f
                }
                if (!valid) {
                    json("""{"error":"Each field must have name, label, and type"}""", 400)
                } else if (sent!!.map { it.jsonObject.getValue("name") }.let { it.size != it.toSet().size }) {
                    json("""{"error":"Duplicate field name"}""", 400)
                } else {
                    // As the server stores them: the body's `id` is dropped and a new one is made (#4320).
                    fields = JsonArray(
                        sent.mapIndexed { i, f ->
                            JsonObject(f.jsonObject + ("id" to JsonPrimitive("save-$saves-$i")))
                        },
                    )
                    json("""{"fields":$fields}""")
                }
            },
        )
        server = MountedServer(routes)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        server.shutdown()
    }

    private fun viewModel() = AdminViewModel(server.apiService, SavedStateHandle(), crypto, TEST_INVITE_ANCHORS, sessionState, mockk(), server.activeHubState)

    // ── Ban list ─────────────────────────────────────────────────────────────

    @Test
    fun `a number added to the ban list is stored by the hub and is what the list then shows`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = viewModel()

            vm.showAddBanDialog()
            vm.addBan("+15551234567", "harassing calls")
            advanceUntilIdle()

            assertTrue(
                "expected POST /api/hubs/hub-a/bans, saw ${routes.seen()}",
                routes.seen().contains("POST /api/hubs/hub-a/bans"),
            )
            val sent = Json.parseToJsonElement(routes.bodiesSentTo("POST /api/hubs/hub-a/bans").single()).jsonObject
            assertEquals("+15551234567", sent.getValue("phone").jsonPrimitive.content)
            // The reason leaves the phone sealed; the typed text is never a key of the body (#2191).
            assertTrue("a plaintext reason must not be sent: $sent", "reason" !in sent)
            val sealed = sent.getValue("encryptedReason").jsonObject
            assertTrue("the ciphertext is not the text", sealed.getValue("encryptedContent").jsonPrimitive.content != "harassing calls")
            assertEquals(
                "sealed to the hub's admin reader, and to nobody else the caller named",
                listOf(adminReader),
                sealed.getValue("envelopes").jsonArray.map { it.jsonObject.getValue("pubkey").jsonPrimitive.content },
            )
            assertTrue("`identifier` is not a field createBanBodySchema declares: $sent", "identifier" !in sent)
            assertNull(vm.uiState.value.bansError)
            // Round trip: the server holds it and the screen shows what the server holds.
            assertEquals(1, bans.size)
            val shown = vm.uiState.value.bans.single()
            // The list holds the sealed reason, which this device opens, and no number, masked or not.
            assertEquals(OpenedBanReason.Text("harassing calls"), vm.uiState.value.banReasons[shown.phoneHash])
            assertEquals(bans.single().getValue("phoneHash").jsonPrimitive.content, shown.phoneHash)
        }

    // Removing a ban and deleting a custom field are destructive, so they only run behind the
    // confirmation dialog (#2540) and are asserted through the real tabs, route and all, in
    // AdminDeletionConfirmationTest — a ViewModel call can no longer reach them without it.

    @Test
    fun `a ban with no reason posts none and shows none`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()

        vm.showAddBanDialog()
        vm.addBan("+15551234568", "   ")
        advanceUntilIdle()

        val sent = Json.parseToJsonElement(routes.bodiesSentTo("POST /api/hubs/hub-a/bans").single()).jsonObject
        assertTrue("no reason, nothing sealed: $sent", "encryptedReason" !in sent && "reason" !in sent)
        assertTrue(vm.uiState.value.banReasons.isEmpty())
        assertEquals(1, vm.uiState.value.bans.size)
    }

    @Test
    fun `a reason no admin of the hub could read is not sent and the dialog stays open`() =
        runTest(UnconfinedTestDispatcher()) {
            adminReaders = { throw NoAdminReaderException() }
            val vm = viewModel()
            vm.showAddBanDialog()

            vm.addBan("+15551234569", "harassing calls")
            advanceUntilIdle()

            assertTrue("nothing is posted", routes.bodiesSentTo("POST /api/hubs/hub-a/bans").isEmpty())
            assertTrue("the refusal reaches the screen", vm.uiState.value.bansError?.isNotBlank() == true)
            assertTrue("the typed input is still on screen", vm.uiState.value.showAddBanDialog)
            assertTrue(bans.isEmpty())
        }

    @Test
    fun `bulk import posts the phones and every one is banned`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()

        vm.showBulkImportDialog()
        vm.bulkImportBans(listOf("+15550000001", "+15550000002"), "list from partner org")
        advanceUntilIdle()

        assertTrue(
            "expected POST /api/hubs/hub-a/bans/bulk, saw ${routes.seen()}",
            routes.seen().contains("POST /api/hubs/hub-a/bans/bulk"),
        )
        assertNull(vm.uiState.value.bansError)
        assertEquals(2, bans.size)
        assertEquals(2, vm.uiState.value.bans.size)
        val sent = Json.parseToJsonElement(routes.bodiesSentTo("POST /api/hubs/hub-a/bans/bulk").single()).jsonObject
        assertTrue("a plaintext reason must not be sent: $sent", "reason" !in sent && "encryptedReason" in sent)
    }

    @Test
    fun `a number the server rejects is reported, not shown as banned`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()

        vm.showAddBanDialog()
        vm.addBan("not-a-number", null)
        advanceUntilIdle()

        assertTrue("an invalid number must not be stored", bans.isEmpty())
        assertTrue(
            "the 400 must reach the screen as an error",
            vm.uiState.value.bansError?.isNotBlank() == true,
        )
        assertTrue(vm.uiState.value.bans.isEmpty())
    }

    // ── A ban belongs to the hub its dialog was opened in ────────────────────

    /** The browsed hub changes while the reason is being sealed, which takes requests of its own. */
    private fun switchHubWhileSealing() {
        adminReaders = {
            server.hubFlow.value = "hub-b"
            listOf(adminReader)
        }
    }

    @Test
    fun `a ban goes to the hub its dialog was opened in when the hub changes while it is sealed`() =
        runTest(UnconfinedTestDispatcher()) {
            switchHubWhileSealing()
            val vm = viewModel()
            vm.showAddBanDialog()

            vm.addBan("+15551234567", "harassing calls")
            advanceUntilIdle()

            assertEquals(listOf<String?>("hub-a"), readersAskedFor)
            assertEquals(1, routes.bodiesSentTo("POST /api/hubs/hub-a/bans").size)
            assertTrue("nothing for hub-b: ${routes.seen()}", "POST /api/hubs/hub-b/bans" !in routes.seen())
        }

    @Test
    fun `an import goes to the hub its dialog was opened in when the hub changes while it is sealed`() =
        runTest(UnconfinedTestDispatcher()) {
            switchHubWhileSealing()
            val vm = viewModel()
            vm.showBulkImportDialog()

            vm.bulkImportBans(listOf("+15550000001"), "list from partner org")
            advanceUntilIdle()

            assertEquals(listOf<String?>("hub-a"), readersAskedFor)
            assertEquals(1, routes.bodiesSentTo("POST /api/hubs/hub-a/bans/bulk").size)
            assertTrue("nothing for hub-b: ${routes.seen()}", "POST /api/hubs/hub-b/bans/bulk" !in routes.seen())
        }

    @Test
    fun `a hub change closes both ban dialogs and a late tap on one sends nothing`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = viewModel()
            vm.showAddBanDialog()
            vm.showBulkImportDialog()

            server.hubFlow.value = "hub-b"
            advanceUntilIdle()

            assertTrue(!vm.uiState.value.showAddBanDialog && !vm.uiState.value.showBulkImportDialog)
            vm.addBan("+15551234567", "harassing calls")
            vm.bulkImportBans(listOf("+15550000001"), null)
            advanceUntilIdle()
            assertTrue("nothing may be sent: ${routes.seen()}", routes.seen().none { it.startsWith("POST") })
        }

    // ── Custom fields ────────────────────────────────────────────────────────

    private fun sampleField(id: String, name: String): org.llamenos.hotline.model.CustomFieldDef =
        Json.decodeFromString(
            """{"id":"$id","name":"$name","label":"${name.replaceFirstChar { it.uppercase() }}",
            |"type":"text","required":false,"visibleToUsers":true,"editableByUsers":true,
            |"context":"all","order":0,"createdAt":"2026-10-20T10:00:00.000Z"}""".trimMargin(),
        )

    @Test
    fun `a saved custom field is stored by the server and reloaded from it`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = viewModel()

            vm.saveCustomField(sampleField("f1", "age"))
            advanceUntilIdle()

            assertTrue(
                "expected PUT /api/settings/custom-fields, saw ${routes.seen()}",
                routes.seen().contains("PUT /api/settings/custom-fields"),
            )
            assertNull(vm.uiState.value.fieldsError)
            assertEquals(1, fields.size)
            assertEquals("age", fields.single().jsonObject.getValue("name").jsonPrimitive.content)
            // The screen reloaded what the server now holds.
            assertEquals(listOf("age"), vm.uiState.value.customFields.map { it.name })
        }

    /** Another admin saves the list after this screen read it, so every id it holds is out of date. */
    private fun TestScope.fieldsReadThenSavedElsewhere(): AdminViewModel {
        fields = JsonArray(listOf("age", "city").map { Json.encodeToJsonElement(sampleField("old-$it", it)) })
        val vm = viewModel()
        vm.loadCustomFields()
        advanceUntilIdle()
        fields = JsonArray(fields.map { JsonObject(it.jsonObject + ("id" to JsonPrimitive("new-${it.jsonObject["name"]}"))) })
        return vm
    }

    private fun stored(key: String) = fields.map { it.jsonObject.getValue(key).jsonPrimitive.content }

    @Test
    fun `an edit replaces the field of that name though the server has given it a new id`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = fieldsReadThenSavedElsewhere()
            val age = vm.uiState.value.customFields.first { it.name == "age" }

            vm.showEditFieldDialog(age)
            vm.saveCustomField(age.copy(label = "Age range"))
            advanceUntilIdle()

            assertNull(vm.uiState.value.fieldsError)
            assertEquals(listOf("age", "city"), stored("name"))
            assertEquals(listOf("Age range", "City"), stored("label"))
        }

    @Test
    fun `a new field with a taken name is refused and replaces nothing`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = fieldsReadThenSavedElsewhere()

            vm.showCreateFieldDialog()
            vm.saveCustomField(sampleField("age", "age").copy(label = "Another"))
            advanceUntilIdle()

            assertEquals(listOf("Age", "City"), stored("label"))
            assertTrue(vm.uiState.value.fieldsError?.isNotBlank() == true)
        }
}

/** The invite anchor the view model asks for (#3133): the crate is not loaded on the JVM. */
private val TEST_INVITE_ANCHORS = InviteSigner { hubId, _ ->
    SignedInviteFields(
        anchor = InviteAnchor(hash = "c".repeat(64), hub = hubId, seq = 1),
        code = "00000000-0000-4000-8000-000000000001",
        signature = InviterSignature(inviterDevice = "d".repeat(64), inviterUserHead = ChainHead(hash = "e".repeat(64), seq = 1), sig = "f".repeat(128)),
    )
}

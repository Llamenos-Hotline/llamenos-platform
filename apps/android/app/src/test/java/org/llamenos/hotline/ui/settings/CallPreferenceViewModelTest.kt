package org.llamenos.hotline.ui.settings

import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.protocol.SharedCallPreference

/**
 * #2193: a volunteer who installs only the mobile app is rung on the number an admin typed, can
 * not see that number, and cannot choose to be rung in the app instead. The screen is only as
 * honest as this view model: what it shows is the server's record, and a change counts only once
 * the server has accepted it.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class CallPreferenceViewModelTest {

    private lateinit var server: MockWebServer
    private var me = meJson(phone = "+15551234567", pref = "phone")
    private var sipStatus: MockResponse = MockResponse().setBody("""{"available":true,"provider":"twilio"}""")
    private var patchResponse: MockResponse = MockResponse().setBody("""{"ok":true}""")
    private val requests = mutableListOf<RecordedRequest>()

    private fun meJson(phone: String, pref: String) = MockResponse().setBody(
        """{"pubkey":"${"a".repeat(64)}","roles":["role-volunteer"],"permissions":[],
            "primaryRole":null,"name":"Sam","phone":"$phone","transcriptionEnabled":false,
            "spokenLanguages":["en"],"uiLanguage":"en","profileCompleted":true,"onBreak":false,
            "callPreference":"$pref","webauthnRequired":false,"webauthnRegistered":false,
            "serverEventKeys":[],"eventKeyEpoch":20000,"eventKeyEpochDuration":86400}""",
    )

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += request
                return when ("${request.method} ${request.path}") {
                    "GET /api/auth/me" -> me
                    "GET /api/telephony/sip-status" -> sipStatus
                    "PATCH /api/auth/me/profile" -> patchResponse
                    else -> MockResponse().setResponseCode(404).setBody("""{"error":"Not Found"}""")
                }
            }
        }
        server.start()
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        server.shutdown()
    }

    private fun newViewModel(): CallPreferenceViewModel {
        val store = InMemoryKeyValueStore()
        store.store(KeystoreService.KEY_HUB_URL, server.url("/").toString().trimEnd('/'))
        val activeHubState = mockk<ActiveHubState>(relaxed = true)
        every { activeHubState.activeHubId } returns MutableStateFlow<String?>("hub-a")
        val apiService = ApiService(
            authInterceptor = mockk(relaxed = true),
            retryInterceptor = mockk(relaxed = true),
            keystoreService = store,
            activeHubState = activeHubState,
        ).also {
            it.client = OkHttpClient()
            it.ioDispatcher = UnconfinedTestDispatcher()
        }
        return CallPreferenceViewModel(apiService)
    }

    private fun patchBodies() = requests.filter { it.method == "PATCH" }.map { it.body.readUtf8() }

    @Test
    fun `the number the organisation holds and the current choice are what the server says`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            advanceUntilIdle()

            val state = vm.state.value
            assertFalse(state.loading)
            assertEquals("+15551234567", state.phone)
            assertEquals("Sam", state.name)
            assertEquals(SharedCallPreference.Phone, state.callPreference)
            assertTrue(state.inAppAvailable)
        }

    @Test
    fun `choosing in-app only sends the preference and updates once the server accepts`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            advanceUntilIdle()

            vm.onEvent(CallPreferenceEvent.SelectPreference(SharedCallPreference.Browser))
            advanceUntilIdle()

            assertEquals(listOf("""{"callPreference":"browser"}"""), patchBodies())
            assertEquals(SharedCallPreference.Browser, vm.state.value.callPreference)
            assertFalse(vm.state.value.saveFailed)
        }

    @Test
    fun `a refused change leaves the shown choice as the server still has it`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            advanceUntilIdle()
            patchResponse = MockResponse().setResponseCode(500).setBody("""{"error":"boom"}""")

            vm.onEvent(CallPreferenceEvent.SelectPreference(SharedCallPreference.Browser))
            advanceUntilIdle()

            assertEquals(SharedCallPreference.Phone, vm.state.value.callPreference)
            assertTrue(vm.state.value.saveFailed)
            assertFalse(vm.state.value.saving)
        }

    @Test
    fun `removing the number sends an empty phone and shows none held`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            advanceUntilIdle()

            vm.onEvent(CallPreferenceEvent.ClearPhone)
            advanceUntilIdle()

            assertEquals(listOf("""{"phone":""}"""), patchBodies())
            assertEquals("", vm.state.value.phone)
        }

    @Test
    fun `saving the profile corrects the number, trimmed`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            advanceUntilIdle()

            vm.onEvent(CallPreferenceEvent.SaveProfile("Sam R", " +15557654321 "))
            advanceUntilIdle()

            assertEquals(listOf("""{"name":"Sam R","phone":"+15557654321"}"""), patchBodies())
            assertEquals("+15557654321", vm.state.value.phone)
            assertEquals("Sam R", vm.state.value.name)
        }

    @Test
    fun `a deployment that cannot ring the app offers no in-app choice`() =
        runTest(UnconfinedTestDispatcher()) {
            sipStatus = MockResponse().setBody("""{"available":false,"provider":"twilio"}""")
            val vm = newViewModel()
            advanceUntilIdle()

            assertFalse(vm.state.value.inAppAvailable)
            assertEquals("+15551234567", vm.state.value.phone)
        }

    @Test
    fun `not knowing whether the app can be rung is treated as it cannot`() =
        runTest(UnconfinedTestDispatcher()) {
            sipStatus = MockResponse().setResponseCode(500).setBody("""{"error":"boom"}""")
            val vm = newViewModel()
            advanceUntilIdle()

            assertFalse(vm.state.value.inAppAvailable)
            assertFalse(vm.state.value.loadFailed)
        }

    @Test
    fun `a failed lookup shows nothing as known and can be retried`() =
        runTest(UnconfinedTestDispatcher()) {
            me = MockResponse().setResponseCode(500).setBody("""{"error":"boom"}""")
            val vm = newViewModel()
            advanceUntilIdle()
            assertTrue(vm.state.value.loadFailed)

            me = meJson(phone = "", pref = "browser")
            vm.onEvent(CallPreferenceEvent.Retry)
            advanceUntilIdle()

            assertFalse(vm.state.value.loadFailed)
            assertEquals(SharedCallPreference.Browser, vm.state.value.callPreference)
        }

    @Test
    fun `phone or both with no number held rings nobody, in-app only does not`() {
        val none = CallPreferenceState(loading = false, phone = "")
        assertTrue(none.copy(callPreference = SharedCallPreference.Phone).phoneRingsNobody)
        assertTrue(none.copy(callPreference = SharedCallPreference.Both).phoneRingsNobody)
        assertFalse(none.copy(callPreference = SharedCallPreference.Browser).phoneRingsNobody)
        assertFalse(none.copy(phone = "+15551234567").phoneRingsNobody)
    }
}

package org.llamenos.hotline.ui.cases

import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.core.CasePurpose
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.api.AuthInterceptor
import org.llamenos.hotline.api.DeviceAccessMonitor
import org.llamenos.hotline.api.RetryInterceptor
import org.llamenos.hotline.api.SessionState
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeyValueStore
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.hotline.hub.HubChainService
import org.llamenos.hotline.hub.GroupKeysService
import org.llamenos.hotline.model.EntityTypesResponse
import org.llamenos.hotline.model.RecordsListResponse
import org.llamenos.protocol.Record
import org.llamenos.protocol.SharedAdminEnvelope
import java.io.File
import java.util.UUID

/**
 * How long the client-side status filter takes when it has the whole bound to scan (#3186).
 *
 * #2779 moved status and severity filtering to the client: with a filter active
 * [CaseManagementViewModel] pages the server's candidate set and opens up to
 * [CaseTriage.SCAN_LIMIT] sealed summaries — an HPKE unwrap and an AES-GCM open for each. iOS
 * measured that path (`CaseStatusFilterTests`, 0.22 s, recorded on #3125) with every record
 * carrying the SAME ciphertext, which lets a decrypt cache flatter the number. This test is the
 * Android half, and it is built so the number means something:
 *
 *  - It drives the PRODUCTION [CaseManagementViewModel] through [CaseManagementViewModel.setStatusFilter];
 *    the scan, the batching, [RecordSummaries.open] and the real native `mobileOpenCase` are the
 *    shipped ones, not a loop re-implementing them.
 *  - The summaries are [CaseTriage.SCAN_LIMIT] + [CaseTriage.BATCH_SIZE] DISTINCT ciphertexts,
 *    each sealed by the native crate (a fresh random key and nonce per call), and each opened
 *    through its own HPKE envelope. The test asserts they are distinct.
 *  - The server is an in-process OkHttp interceptor serving pre-encoded pages, so the figure is
 *    the client's work — HTTP stack, JSON decode, crypto — without network latency.
 *
 * The elapsed time is REPORTED, never asserted: a wall-clock threshold on a shared CI runner is
 * a flake generator, and whether the figure is acceptable is a question for real handsets (#3125).
 * It is written to logcat (tag [TAG]) and to the instrumentation status stream, where
 * `am instrument -w` and the Gradle connected-test output both show it. What IS asserted is that
 * the scan did what the number claims to measure: it opened every summary up to the bound,
 * found exactly the matches, and said it stopped at the bound.
 *
 * Runs on a device/emulator with the debug (`test-kdf`) native library, under
 * `-e cucumberUseAndroidJUnitRunner true -e class <this class>`. No server.
 */
@RunWith(AndroidJUnit4::class)
class CaseFilterScanTimingTest {

    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true; explicitNulls = false }

    private val hubId = "hub-scan-timing"
    private val closedEvery = 4

    private lateinit var crypto: CryptoService
    private lateinit var hubScope: CoroutineScope
    private lateinit var activeHubState: ActiveHubState
    private lateinit var viewModel: CaseManagementViewModel
    private lateinit var dataStoreFile: File

    /** Every record the fake hub holds, newest first — the order the server pages them in. */
    private lateinit var served: List<Record>

    /** `GET …/records` requests the production scan issued while it ran. */
    private val recordRequests = mutableListOf<String>()

    private class MemoryStore : KeyValueStore {
        private val values = mutableMapOf<String, String>()
        override fun store(key: String, value: String) { values[key] = value }
        override fun retrieve(key: String): String? = values[key]
        override fun delete(key: String) { values.remove(key) }
        override fun clear(): Boolean { values.clear(); return true }
        override fun contains(key: String): Boolean = values.containsKey(key)
    }

    @Before
    fun setUp(): Unit = runBlocking {
        crypto = CryptoService()
        assertTrue(
            "the native crypto library must be loaded — a timing taken against a mock proves nothing",
            crypto.nativeLibLoaded,
        )
        crypto.generateDeviceKeys("scan-timing-device", "24681357")

        // More candidates than the bound, so the scan has to stop at it: the worst case a filter reaches.
        served = (0 until CaseTriage.SCAN_LIMIT + CaseTriage.BATCH_SIZE).map { sealedRecord(it) }

        val pages = Pages(served).also { it.encodeEveryPageTheTestRequests() }
        val backend = Interceptor { chain ->
            val url = chain.request().url
            val body = when {
                url.encodedPath.endsWith("/records") -> {
                    recordRequests += url.toString()
                    pages.page(
                        page = url.queryParameter("page")?.toInt() ?: 1,
                        limit = url.queryParameter("limit")?.toInt() ?: 20,
                    )
                }
                url.encodedPath.endsWith("/entity-types") -> json.encodeToString(EntityTypesResponse(emptyList()))
                else -> error("the fake hub has no route for ${url.encodedPath}")
            }
            Response.Builder()
                .request(chain.request())
                .protocol(Protocol.HTTP_1_1)
                .code(200)
                .message("OK")
                .body(body.toResponseBody("application/json".toMediaType()))
                .build()
        }

        val store = MemoryStore().also { it.store(KeystoreService.KEY_HUB_URL, "http://hub.test") }
        hubScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        dataStoreFile = File(instrumentation.targetContext.cacheDir, "scan-timing-${UUID.randomUUID()}.preferences_pb")
        activeHubState = ActiveHubState(
            PreferenceDataStoreFactory.create(scope = hubScope, produceFile = { dataStoreFile }),
            hubScope,
        )
        val apiService = ApiService(AuthInterceptor(crypto, DeviceAccessMonitor(store)), RetryInterceptor(), store, activeHubState).also {
            it.client = OkHttpClient.Builder().addInterceptor(backend).build()
        }

        // The production session, behind the production hub-chain gate (#2963) — the same graph
        // Hilt builds, so nothing on the scan path is stubbed.
        val sessionState = SessionState(store, HubChainService(apiService, crypto, store, GroupKeysService(apiService, crypto, store)))
        instrumentation.runOnMainSync {
            viewModel = CaseManagementViewModel(apiService, crypto, sessionState, activeHubState)
        }
        // Choosing the hub makes the view model run its ordinary unfiltered refresh; let it settle
        // so the timed scans below start from a quiet screen.
        activeHubState.setActiveHub(hubId)
        awaitSettled()
        assertNull(viewModel.uiState.value.recordsError)
        assertEquals(
            "the unfiltered list is one server page",
            served.take(20).map { it.id },
            viewModel.uiState.value.records.map { it.id },
        )
        recordRequests.clear()
    }

    @After
    fun tearDown() {
        crypto.lock()
        hubScope.cancel()
        dataStoreFile.delete()
    }

    @Test
    fun theClientFilterScansTheWholeBoundOverDistinctSealedSummaries() {
        val ciphertexts = served.map { it.encryptedSummary }
        assertEquals(
            "every record must carry its own ciphertext, or a decrypt cache can flatter the figure",
            ciphertexts.size,
            ciphertexts.toSet().size,
        )
        assertEquals(
            "every record must carry its own wrapped key as well",
            served.size,
            served.map { it.summaryEnvelopes.single().ct }.toSet().size,
        )

        // The first scan is cold (the JIT has not seen this path); the rest are what a user sees on
        // the next filter change. Alternating the wanted status makes each one a new scan rather
        // than a repeat of the last.
        val wantedByRun = listOf("closed", "open", "closed")
        val elapsedMs = wantedByRun.map { wanted ->
            val (elapsed, state) = timedFilter(wanted)

            val inScope = served.take(CaseTriage.SCAN_LIMIT).indices
            val expected = inScope.count { (statusOf(it) == wanted) }
            assertNull("the scan failed: ${state.recordsError}", state.recordsError)
            assertEquals("the scan opens every summary up to the bound, no more", CaseTriage.SCAN_LIMIT, recordRequests.size * CaseTriage.BATCH_SIZE)
            assertEquals("the filter found exactly the records with status $wanted", expected, state.recordsTotal)
            assertTrue("the result says it stopped at the bound", state.filterScanBounded)
            assertEquals(
                "every opened summary is kept for the list to show",
                CaseTriage.SCAN_LIMIT,
                state.decryptedRecordSummaries.size,
            )
            assertTrue(state.records.all { state.decryptedRecordSummaries[it.id]?.status == wanted })
            recordRequests.clear()
            elapsed
        }

        report(elapsedMs)
    }

    // ---- the measured path ----

    /** Set the status filter on the production view model and time it until the result is on screen. */
    private fun timedFilter(wanted: String): Pair<Long, CaseUiState> {
        val started = SystemClock.elapsedRealtimeNanos()
        instrumentation.runOnMainSync { viewModel.setStatusFilter(wanted) }
        assertTrue(
            "the filter must start loading synchronously, or the wait below could return before it ran",
            viewModel.uiState.value.let { it.isLoadingRecords || it.isRefreshingRecords },
        )
        val state = awaitSettled()
        val elapsedMs = (SystemClock.elapsedRealtimeNanos() - started) / 1_000_000
        return elapsedMs to state
    }

    private fun awaitSettled(): CaseUiState = runBlocking {
        withTimeout(SETTLE_TIMEOUT_MS) {
            viewModel.uiState.first {
                !it.isLoadingRecords && !it.isRefreshingRecords && !it.isLoadingEntityTypes && it.records.isNotEmpty()
            }
        }
    }

    private fun report(elapsedMs: List<Long>) {
        val scanned = CaseTriage.SCAN_LIMIT
        val lines = elapsedMs.mapIndexed { run, ms ->
            val label = if (run == 0) "cold" else "warm"
            "scan ${run + 1} ($label): $ms ms for $scanned distinct sealed summaries " +
                "(${"%.3f".format(ms.toDouble() / scanned)} ms each, ${scanned / CaseTriage.BATCH_SIZE} pages of ${CaseTriage.BATCH_SIZE})"
        }
        val summary = buildString {
            appendLine("CaseFilterScanTiming — ${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}, " +
                "API ${android.os.Build.VERSION.SDK_INT}, ${android.os.Build.SUPPORTED_ABIS.first()}")
            lines.forEach { appendLine(it) }
        }.trimEnd()
        Log.i(TAG, summary)
        println(summary)
        instrumentation.sendStatus(
            0,
            Bundle().apply { putString(android.app.Instrumentation.REPORT_KEY_STREAMRESULT, "\n$summary\n") },
        )
    }

    // ---- fixture: distinct sealed summaries ----

    private fun statusOf(index: Int): String = if (index % closedEvery == 0) "closed" else "open"

    /** One record whose summary the native crate sealed fresh: its own key, nonce and HPKE envelope. */
    private suspend fun sealedRecord(index: Int): Record {
        val summary = buildJsonObject {
            put("title", JsonPrimitive("Case $index — welfare check, second-floor flat"))
            put("description", JsonPrimitive("Caller $index reports a neighbour has not answered the door since Tuesday. " + "Details sealed with the record. ".repeat(6)))
            put("status", JsonPrimitive(statusOf(index)))
            put("severity", JsonPrimitive(if (index % 3 == 0) "high" else "medium"))
        }
        val sealed = crypto.sealCase(CasePurpose.SUMMARY, summary.toString(), emptyList())
        return Record(
            assignedTo = emptyList(),
            blindIndexes = emptyMap(),
            contactCount = 0.0,
            createdAt = "2026-11-01T00:00:00.000Z",
            createdBy = "scan-timing",
            encryptedSummary = sealed.ciphertextHex,
            entityTypeID = "entity-case",
            eventIDS = emptyList(),
            fileCount = 0.0,
            hubID = hubId,
            id = "record-%05d".format(index),
            interactionCount = 0.0,
            reportCount = 0.0,
            reportIDS = emptyList(),
            summaryEnvelopes = sealed.envelopes.map { SharedAdminEnvelope(ct = it.ct, enc = it.enc, pubkey = it.pubkey) },
            updatedAt = "2026-11-01T00:00:00.000Z",
        )
    }

    /** The server's paging of [records]; each page is encoded once, ahead of time, so JSON encoding is not in the timing. */
    private inner class Pages(private val records: List<Record>) {
        private val cache = mutableMapOf<Pair<Int, Int>, String>()

        /** The unfiltered list's first page and every page of the scan, encoded before any clock starts. */
        fun encodeEveryPageTheTestRequests() {
            page(1, 20)
            (1..(records.size + CaseTriage.BATCH_SIZE - 1) / CaseTriage.BATCH_SIZE).forEach { page(it, CaseTriage.BATCH_SIZE) }
        }

        fun page(page: Int, limit: Int): String = cache.getOrPut(page to limit) {
            val start = (page - 1) * limit
            val slice = if (start >= records.size) emptyList() else records.subList(start, minOf(start + limit, records.size))
            json.encodeToString(
                RecordsListResponse(
                    records = slice,
                    total = records.size,
                    page = page,
                    limit = limit,
                    hasMore = start + limit < records.size,
                ),
            )
        }
    }

    private companion object {
        const val TAG = "CaseFilterScanTiming"
        const val SETTLE_TIMEOUT_MS = 120_000L
    }
}

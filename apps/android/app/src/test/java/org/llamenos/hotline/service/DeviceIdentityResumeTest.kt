package org.llamenos.hotline.service

import io.mockk.clearMocks
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.llamenos.core.ActiveDeviceKey
import org.llamenos.core.SigchainLink
import org.llamenos.core.SigchainVerifiedState
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.crypto.CryptoException
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.DeviceKeyState
import org.llamenos.hotline.crypto.EncryptedDeviceKeys
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.ui.auth.storeDeviceKeys
import org.llamenos.protocol.AppendSigchainLinkBody
import org.llamenos.protocol.DistributePukEnvelopesBody
import org.llamenos.protocol.DistributePukEnvelopesBodyEnvelope
import org.llamenos.protocol.DistributePukEnvelopesResponse
import org.llamenos.protocol.PukEnvelopeResponse
import org.llamenos.protocol.SharedAuthorEnvelope
import org.llamenos.protocol.SigchainLinkRecord
import org.llamenos.protocol.SigchainLinkType
import org.llamenos.protocol.SigchainResponse
import org.llamenos.protocol.SigchainResponseLink
import java.security.MessageDigest
import java.security.SecureRandom

/**
 * #3051: [DeviceRegistrationManager.ensureIdentity] finishes an identity
 * initialisation that stopped part-way, and a restore of another identity does
 * not leave it failing closed.
 *
 * The `puk_epoch` link binds the PUK's public keys into the chain; a chain with
 * genesis but no `puk_epoch` leaves the generation-1 envelope with nothing to be
 * checked against. Such a chain must be resumed, not verified as if finished.
 *
 * JVM tests have no native library, so [CryptoService] is answered by a
 * self-consistent stand-in for the crate: links are hash-chained over their
 * payload, and its verifier recomputes every hash and reads the genesis's X-Wing
 * key, so a tampered prefix fails here as it would in Rust. The crate's own
 * verifier is exercised over UniFFI by the instrumented DeviceBindingVectorTest.
 * The server is an in-memory chain that refuses an append off its head, and
 * upserts envelopes on (device, generation), as the real routes do.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class DeviceIdentityResumeTest {

    private val testDispatcher = UnconfinedTestDispatcher()
    private val random = SecureRandom()
    private fun hex(bytes: Int) = ByteArray(bytes).also(random::nextBytes).joinToString("") { "%02x".format(it) }

    private data class Device(val user: String, val x25519: String, val kem: String, val deviceId: String)

    private fun newDevice(deviceId: String) = Device(hex(32), hex(32), hex(1216), deviceId)

    // ---- the server ----
    private val links = mutableListOf<SigchainResponseLink>()
    private val envelopes = mutableListOf<DistributePukEnvelopesBodyEnvelope>()

    /** The PUK states the stand-in for Rust created, in order. */
    private val puks = mutableListOf<JsonObject>()

    private lateinit var apiService: ApiService
    private lateinit var cryptoService: CryptoService
    private lateinit var store: InMemoryKeyValueStore
    private lateinit var device: Device

    @Before
    fun setup() {
        store = InMemoryKeyValueStore()
        apiService = mockk()
        cryptoService = mockk()
        coEvery { apiService.getSigchain(any()) } answers { SigchainResponse(links = links.toList()) }
        coEvery { apiService.appendSigchainLink(any(), any()) } answers { append(firstArg(), secondArg()) }
        coEvery { apiService.distributePukEnvelopes(any()) } answers {
            val body = firstArg<DistributePukEnvelopesBody>()
            for (e in body.envelopes) {
                envelopes.removeAll { it.deviceID == e.deviceID && it.generation == e.generation }
                envelopes.add(e)
            }
            DistributePukEnvelopesResponse(distributed = body.envelopes.size, envelopes = emptyList())
        }
        coEvery { apiService.getPukEnvelope(any()) } answers { storedEnvelope(firstArg()) }
        unlock(newDevice("device-identity"))
    }

    /** How many more envelope reads answer another seed's envelope (#4083). */
    private var strayEnvelopeReads = 0

    /** The server's `GET /api/puk/envelopes/:deviceId`: the newest envelope stored for [deviceId]. */
    private fun storedEnvelope(deviceId: String): PukEnvelopeResponse {
        val stored = envelopes.lastOrNull { it.deviceID == deviceId } ?: throw ApiException(404, "no envelope")
        val envelope = if (strayEnvelopeReads > 0) {
            strayEnvelopeReads--
            SharedAuthorEnvelope(ct = "f".repeat(stored.envelope.ct.length), enc = stored.envelope.enc)
        } else {
            stored.envelope
        }
        return PukEnvelopeResponse(
            createdAt = "2026-11-27T00:00:00Z", deviceID = deviceId, envelope = envelope,
            generation = stored.generation, id = "env", userPubkey = links.firstOrNull()?.userPubkey ?: "",
        )
    }

    /** Every append body the server was sent, in order. */
    private val posted = mutableListOf<AppendSigchainLinkBody>()

    /**
     * How many more appends the server keeps; null keeps every one. Past it, an append
     * is answered 201 and not kept — a server that accepts a re-submission and loses it.
     */
    private var keepAppends: Int? = null

    private fun append(user: String, body: AppendSigchainLinkBody): SigchainLinkRecord {
        posted += body
        val keep = keepAppends
        if (keep != null) keepAppends = keep - 1
        val head = links.lastOrNull()
        if (keep == null || keep > 0) {
            if (body.seqNo != (head?.seqNo ?: 0) + 1) throw ApiException(409, "sequence mismatch")
            if (body.prevHash != head?.hash) throw ApiException(409, "prevHash mismatch")
        }
        val link = SigchainResponseLink(
            createdAt = "2026-11-27T00:00:00Z",
            hash = body.hash,
            id = java.util.UUID.randomUUID().toString(),
            linkType = body.linkType.value,
            payload = body.payload,
            seqNo = body.seqNo,
            signature = body.signature,
            signerDeviceID = body.signerDeviceID,
            signerPubkey = body.signerPubkey,
            timestamp = body.timestamp,
            userPubkey = user,
            prevHash = body.prevHash,
        )
        if (keep == null || keep > 0) links.add(link)
        return SigchainLinkRecord(
            createdAt = link.createdAt, hash = link.hash, id = link.id, linkType = link.linkType,
            payload = link.payload, seqNo = link.seqNo, signature = link.signature,
            signerDeviceID = link.signerDeviceID, signerPubkey = link.signerPubkey,
            timestamp = link.timestamp, userPubkey = user, prevHash = link.prevHash,
        )
    }

    // ---- the stand-in for Rust CryptoState ----

    private fun entryHash(seq: Long, prevHash: String?, timestamp: String, deviceId: String, signer: String, payloadJson: String): String {
        val canonical = "$seq|$prevHash|$timestamp|$deviceId|$signer|${Json.parseToJsonElement(payloadJson)}"
        return MessageDigest.getInstance("SHA-256").digest(canonical.toByteArray()).joinToString("") { "%02x".format(it) }
    }

    /** Load [d] as the unlocked device: its keys, and the operations Rust performs with them. */
    private fun unlock(d: Device) {
        device = d
        every { cryptoService.signingPubkeyHex } returns d.user
        every { cryptoService.kemPubkeyHex } returns d.kem
        every { cryptoService.deviceId } returns d.deviceId
        coEvery { cryptoService.userInitPayload() } answers {
            buildJsonObject {
                put("type", "user_init")
                put("deviceId", d.deviceId)
                put("devicePubkey", d.user)
                put("deviceEncryptionPubkey", d.x25519)
                put("encryptionPubkey", d.kem)
                put("format", 2)
                put("pop", hex(64))
            }.toString()
        }
        coEvery { cryptoService.createInitialPuk(any()) } answers {
            // As the crate's `mobile_puk_create` does: the envelope's address is the
            // device ID the verified chain names for this device's keys, never its
            // local ID (#4036).
            val request = Json.parseToJsonElement(firstArg<String>()).jsonObject
            pukRequests.add(request)
            val chain = request.getValue("links")
            val verified = verify(chain.toString())
            extendsHeldHead(request, chain as JsonArray, verified)
            val address = pukAddress(chain, d)
            val state = buildJsonObject {
                put("generation", 1)
                put("signPubkeyHex", hex(32))
                put("dhPubkeyHex", hex(32))
            }
            puks.add(state)
            val ct = hex(48)
            sealed[ct] = Sealed(d.x25519, address, state)
            buildJsonObject {
                put("pukState", state)
                put("envelope", buildJsonObject { put("ct", ct); put("enc", hex(32)) })
                put("deviceId", address)
            }.toString()
        }
        coEvery { cryptoService.owedPukEnvelope(any()) } answers {
            owed(Json.parseToJsonElement(firstArg<String>()).jsonObject, d)?.let { (address, claim) ->
                org.llamenos.core.OwedPukEnvelope(address, claim.getValue("generation").jsonPrimitive.int.toUInt())
            }
        }
        coEvery { cryptoService.checkPukEnvelope(any(), any()) } answers {
            checkEnvelope(firstArg(), Json.parseToJsonElement(secondArg<String>()).jsonObject, d)
        }
        coEvery { cryptoService.createSigchainLink(any(), any(), any(), any(), any()) } answers {
            val id = arg<String>(0)
            val seq = arg<Long>(1)
            val prev = arg<String?>(2)
            val ts = arg<String>(3)
            val payload = arg<String>(4)
            val h = entryHash(seq, prev, ts, d.deviceId, d.user, payload)
            SigchainLink(id, seq.toULong(), prev, h, d.deviceId, d.user, hex(64), ts, payload)
        }
        coEvery { cryptoService.verifySigchain(any()) } answers { verify(firstArg()) }
        coEvery { cryptoService.hubChainCall(any()) } answers {
            val req = Json.parseToJsonElement(firstArg<String>()).jsonObject
            val op = req.getValue("op").jsonPrimitive.content
            check(op == "sigchainAppendBody") { "unexpected crate op $op" }
            buildJsonObject { put("body", appendBody(req.getValue("link").jsonObject)) }.toString()
        }
    }

    /** What each envelope the stand-in for Rust sealed opens to: its recipient key, its address (AAD), the PUK state. */
    private data class Sealed(val x25519: String, val deviceId: String, val state: JsonObject)

    private val sealed = mutableMapOf<String, Sealed>()

    /**
     * As the crate's `owed_puk_envelope_in` (#4086): this device's address and the chain's
     * current `puk_epoch` claim, when that claim was sealed to it — generation 1 to the
     * device that signed it. The crate's own rule, every generation included, is tested in
     * packages/crypto `puk.rs` and over UniFFI in `ffi_v3.rs`.
     */
    private fun owed(request: JsonObject, d: Device): Pair<String, JsonObject>? {
        val chain = request.getValue("links") as JsonArray
        extendsHeldHead(request, chain, verify(chain.toString()))
        val claim = chain.map { crateShape(it.jsonObject) }.lastOrNull {
            Json.parseToJsonElement(it.getValue("payloadJson").jsonPrimitive.content).jsonObject["type"]?.jsonPrimitive?.content == "puk_epoch"
        } ?: return null
        if (claim.getValue("signerPubkey").jsonPrimitive.content != d.user) return null
        return pukAddress(chain, d) to Json.parseToJsonElement(claim.getValue("payloadJson").jsonPrimitive.content).jsonObject
    }

    /** The failure `CryptoService.checkPukEnvelope` throws for the crate's `puk_envelope_mismatch`. */
    private fun mismatch(detail: String) =
        CryptoException("PUK envelope check failed: sigchain rejected (puk_envelope_mismatch): $detail")

    /**
     * As the crate's `check_puk_envelope_in` (#4086): the served envelope must be the owed
     * one and open, with [d]'s key at its address, to the keys the claim names.
     */
    private fun checkEnvelope(served: PukEnvelopeResponse?, request: JsonObject, d: Device): org.llamenos.core.OwedPukEnvelope? {
        val (address, claim) = owed(request, d) ?: return null
        val generation = claim.getValue("generation").jsonPrimitive.int
        if (served == null) throw mismatch("no PUK envelope is served for device $address at generation $generation")
        if (served.userPubkey != d.user || served.deviceID != address || served.generation != generation) {
            throw mismatch("the PUK envelope served is not the one owed to device $address at generation $generation")
        }
        val opened = sealed[served.envelope.ct]?.takeIf { it.x25519 == d.x25519 && it.deviceId == address }
            ?: throw mismatch("the PUK envelope served does not open with this device's key")
        if (opened.state.getValue("signPubkeyHex") != claim.getValue("signPubkey") ||
            opened.state.getValue("dhPubkeyHex") != claim.getValue("dhPubkey")
        ) {
            throw mismatch("the PUK envelope served opens to a seed whose keys are not the ones the chain claims")
        }
        return org.llamenos.core.OwedPukEnvelope(address, generation.toUInt())
    }

    /** Every PUK chain request the stand-in for Rust was handed, in order. */
    private val pukRequests = mutableListOf<JsonObject>()

    /**
     * As the crate's `extends_held_head` (#4042): the request must carry `heldHead`,
     * and the served chain must be its user's and carry the held head at its seq.
     * The crate's own check runs over UniFFI in packages/crypto `ffi_v3.rs`
     * (`a_chain_cut_short_before_a_device_remove_is_refused_on_mobile`).
     */
    private fun extendsHeldHead(request: JsonObject, chain: JsonArray, verified: SigchainVerifiedState) {
        val held = request["heldHead"]?.jsonObject ?: throw CryptoException("pukAddresses: missing field `heldHead`")
        val seq = held.getValue("seq").jsonPrimitive.content.toInt()
        val at = chain.getOrNull(seq - 1)?.jsonObject?.let(::crateShape)
        if (held.getValue("userPubkey").jsonPrimitive.content != verified.userPubkey ||
            at == null || at.getValue("entryHash").jsonPrimitive.content != held.getValue("hash").jsonPrimitive.content
        ) {
            throw CryptoException("puk_head_not_extended: the served chain does not extend the head this device holds")
        }
    }

    /**
     * As the crate's `own_puk_address_of`: the `deviceId` of the link that added the
     * device whose signing key is [d]'s, which must name [d]'s X25519 key.
     */
    private fun pukAddress(chain: JsonArray, d: Device): String {
        val adding = chain.map { Json.parseToJsonElement(crateShape(it.jsonObject).getValue("payloadJson").jsonPrimitive.content).jsonObject }
            .firstOrNull { it["devicePubkey"]?.jsonPrimitive?.content == d.user }
            ?: throw CryptoException("puk_no_address: the sigchain does not authorise device ${d.user}")
        if (adding["deviceEncryptionPubkey"]?.jsonPrimitive?.content != d.x25519) {
            throw CryptoException("puk_no_address: another X25519 key for device ${d.user}")
        }
        return adding.getValue("deviceId").jsonPrimitive.content
    }

    /**
     * As the crate's `sigchainAppendBody` makes it (`sigchain::append_body`): the held
     * link's signed fields unchanged, its link type the one its payload type names, and a
     * link whose hash does not cover its fields refused.
     */
    private fun appendBody(record: JsonObject): JsonObject {
        val l = crateShape(record)
        val seq = l.getValue("seq").jsonPrimitive.content.toLong()
        val prevHash = (l.getValue("prevHash") as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content
        val payloadJson = l.getValue("payloadJson").jsonPrimitive.content
        val h = entryHash(seq, prevHash, l.getValue("timestamp").jsonPrimitive.content,
            l.getValue("signerDeviceId").jsonPrimitive.content, l.getValue("signerPubkey").jsonPrimitive.content, payloadJson)
        if (h != l.getValue("entryHash").jsonPrimitive.content) throw CryptoException("held sigchain link at seq $seq does not carry its own hash")
        val payload = Json.parseToJsonElement(payloadJson).jsonObject
        val linkType = when (val type = payload.getValue("type").jsonPrimitive.content) {
            "user_init" -> "genesis"
            "device_add", "device_remove", "key_rotate", "puk_epoch" -> type
            else -> throw CryptoException("no append link type for $type")
        }
        return buildJsonObject {
            put("seqNo", seq)
            put("linkType", linkType)
            put("payload", payload)
            put("signature", record.getValue("signature"))
            put("prevHash", prevHash?.let { JsonPrimitive(it) } ?: JsonNull)
            put("hash", h)
            put("signerDeviceId", record.getValue("signerDeviceId"))
            put("signerPubkey", record.getValue("signerPubkey"))
            put("timestamp", record.getValue("timestamp"))
        }
    }

    /**
     * A link in the crate's `SigchainLink` shape, from either shape the crate
     * accepts (`sigchain::link_from_any_shape`, #3133): the server's record
     * (`seqNo`, `hash`, `prevHash` with `""` for the genesis, `payload` as an
     * object) — what [DeviceRegistrationManager] hands it — or the crate's own.
     */
    private fun crateShape(l: JsonObject): JsonObject {
        if (!l.containsKey("seqNo")) return l
        val prev = (l["prevHash"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content?.takeIf { it.isNotEmpty() }
        return buildJsonObject {
            put("seq", l.getValue("seqNo").jsonPrimitive.content.toLong())
            put("prevHash", prev?.let { JsonPrimitive(it) } ?: JsonNull)
            put("entryHash", l.getValue("hash").jsonPrimitive.content)
            put("signerDeviceId", l.getValue("signerDeviceId").jsonPrimitive.content)
            put("signerPubkey", l.getValue("signerPubkey").jsonPrimitive.content)
            put("timestamp", l.getValue("timestamp").jsonPrimitive.content)
            put("payloadJson", l.getValue("payload").toString())
        }
    }

    private fun verify(linksJson: String): SigchainVerifiedState {
        val chain = Json.parseToJsonElement(linksJson) as JsonArray
        if (chain.isEmpty()) throw CryptoException("sigchain must have at least one link")
        var prev: String? = null
        var genesis: JsonObject? = null
        chain.forEachIndexed { i, el ->
            val l = crateShape(el.jsonObject)
            val seq = l.getValue("seq").jsonPrimitive.content.toLong()
            val prevHash = (l.getValue("prevHash") as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content
            val signer = l.getValue("signerPubkey").jsonPrimitive.content
            val payloadJson = l.getValue("payloadJson").jsonPrimitive.content
            val h = entryHash(seq, prevHash, l.getValue("timestamp").jsonPrimitive.content,
                l.getValue("signerDeviceId").jsonPrimitive.content, signer, payloadJson)
            if (seq != i + 1L || prevHash != prev) throw CryptoException("chain_prev_hash at seq $seq")
            if (h != l.getValue("entryHash").jsonPrimitive.content) throw CryptoException("entry hash mismatch at seq $seq")
            val payload = Json.parseToJsonElement(payloadJson).jsonObject
            if (i == 0) {
                if (payload["type"]?.jsonPrimitive?.content != "user_init" ||
                    payload["devicePubkey"]?.jsonPrimitive?.content != signer
                ) {
                    throw CryptoException("bad genesis")
                }
                genesis = payload
            } else if (signer != genesis!!.getValue("devicePubkey").jsonPrimitive.content) {
                throw CryptoException("unauthorised signer at seq $seq")
            }
            prev = h
        }
        val g = genesis!!
        val user = g.getValue("devicePubkey").jsonPrimitive.content
        return SigchainVerifiedState(
            userPubkey = user,
            verifiedCount = chain.size.toULong(),
            headSeq = chain.size.toULong(),
            headHash = prev!!,
            activeDevicePubkeys = listOf(user),
            activeDeviceKeys = listOf(ActiveDeviceKey(user, g.getValue("encryptionPubkey").jsonPrimitive.content, 2u)),
            namedKeys = emptyList(),
        )
    }

    private fun manager() = DeviceRegistrationManager(apiService, cryptoService, store, CoroutineScope(testDispatcher))

    /** Stop an initialisation after its genesis: the PUK envelope POST fails. */
    private suspend fun strandAfterGenesis() {
        coEvery { apiService.distributePukEnvelopes(any()) } throws java.io.IOException("offline") andThenAnswer {
            val body = firstArg<DistributePukEnvelopesBody>()
            envelopes.addAll(body.envelopes)
            DistributePukEnvelopesResponse(distributed = body.envelopes.size, envelopes = emptyList())
        }
        assertTrue(manager().ensureIdentity().isFailure)
        assertEquals(listOf("genesis"), links.map { it.linkType })
    }

    /**
     * The chain the server holds is complete: genesis then a generation-1
     * `puk_epoch` naming the PUK whose envelope was stored for this device, and
     * this device recorded that chain's head.
     */
    private fun assertCompleteChain() {
        assertEquals(listOf("genesis", "puk_epoch"), links.map { it.linkType })
        val epoch = links[1].payload!!.jsonObject
        val puk = puks.last()
        assertEquals("puk_epoch", epoch.getValue("type").jsonPrimitive.content)
        assertEquals(1, epoch.getValue("generation").jsonPrimitive.int)
        assertEquals(puk.getValue("signPubkeyHex"), epoch.getValue("signPubkey"))
        assertEquals(puk.getValue("dhPubkeyHex"), epoch.getValue("dhPubkey"))
        assertEquals(listOf(device.deviceId to 1), envelopes.map { it.deviceID to it.generation })
        verify(cryptoLinksJson())
        assertEquals("${device.user}:2:${links[1].hash}", store.retrieve(KeystoreService.KEY_SIGCHAIN_HEAD))
    }

    private fun cryptoLinksJson(chain: List<SigchainResponseLink> = links): String = JsonArray(
        chain.map { l ->
            buildJsonObject {
                put("seq", l.seqNo)
                put("prevHash", l.prevHash?.let { JsonPrimitive(it) } ?: JsonNull)
                put("entryHash", l.hash)
                put("signerDeviceId", l.signerDeviceID)
                put("signerPubkey", l.signerPubkey)
                put("timestamp", l.timestamp)
                put("payloadJson", l.payload.toString())
            }
        },
    ).toString()

    /**
     * #4083: the network drops under the PUK envelope POST. Setup is reported unfinished
     * (the banner's state), and the retry finishes it from the server's head with no
     * second genesis.
     */
    @Test
    fun `an envelope POST the network drops is reported unfinished and the retry finishes from the server head`() =
        runTest(testDispatcher) {
            val registration = manager()
            coEvery { apiService.distributePukEnvelopes(any()) } throws java.io.IOException("offline") andThenAnswer {
                val body = firstArg<DistributePukEnvelopesBody>()
                envelopes.addAll(body.envelopes)
                DistributePukEnvelopesResponse(distributed = body.envelopes.size, envelopes = emptyList())
            }

            assertTrue(registration.ensureIdentity().isFailure)
            assertEquals(listOf("genesis"), links.map { it.linkType })
            assertEquals(DeviceRegistrationManager.SetupState.UNFINISHED, registration.setupState.value)

            val result = registration.ensureIdentity()

            assertTrue(result.exceptionOrNull()?.toString(), result.isSuccess)
            assertCompleteChain()
            assertEquals(DeviceRegistrationManager.SetupState.COMPLETE, registration.setupState.value)
            assertEquals(1, posted.count { it.linkType == SigchainLinkType.Genesis })
        }

    /** #4083: the envelope names the seed it seals by the key its claim names. */
    @Test
    fun `the envelope names the seed its claim names`() = runTest(testDispatcher) {
        val result = manager().ensureIdentity()
        assertTrue(result.exceptionOrNull()?.toString(), result.isSuccess)
        assertCompleteChain()
        val epoch = links[1].payload!!.jsonObject
        assertEquals(listOf(epoch.getValue("dhPubkey").jsonPrimitive.content), envelopes.map { it.dhPubkey })
    }

    /**
     * #4083: after the claim, a stored envelope that is not the one sealed with the claimed seed
     * is reported — and still reported by a retry that only verifies the claimed chain — until
     * the server answers the sealed one.
     */
    @Test
    fun `a stored envelope not sealed with the claimed seed is reported until the server stores the sealed one`() =
        runTest(testDispatcher) {
            val registration = manager()
            strayEnvelopeReads = 2

            repeat(2) {
                val result = registration.ensureIdentity()
                assertTrue(result.exceptionOrNull() is PukEnvelopeMismatchException)
                assertEquals(listOf("genesis", "puk_epoch"), links.map { it.linkType })
                assertTrue(registration.setupState.value != DeviceRegistrationManager.SetupState.COMPLETE)
            }

            val result = registration.ensureIdentity()
            assertTrue(result.exceptionOrNull()?.toString(), result.isSuccess)
            assertEquals(DeviceRegistrationManager.SetupState.COMPLETE, registration.setupState.value)
            assertCompleteChain()
        }

    @Test
    fun `a genesis-only chain is resumed to its puk_epoch`() = runTest(testDispatcher) {
        strandAfterGenesis()

        val result = manager().ensureIdentity()

        assertTrue(result.exceptionOrNull()?.toString(), result.isSuccess)
        assertCompleteChain()
    }

    /**
     * #4042: the generation-1 PUK is created against the head this device holds — the
     * chain it just verified, recorded before the create — never the served chain alone.
     */
    @Test
    fun `the generation-1 PUK is created against the head this device just verified`() = runTest(testDispatcher) {
        val result = manager().ensureIdentity()

        assertTrue(result.exceptionOrNull()?.toString(), result.isSuccess)
        val held = pukRequests.single().getValue("heldHead").jsonObject
        assertEquals(device.user, held.getValue("userPubkey").jsonPrimitive.content)
        assertEquals(1, held.getValue("seq").jsonPrimitive.int)
        assertEquals(links[0].hash, held.getValue("hash").jsonPrimitive.content)
    }

    /**
     * #4042: a PUK request (rotate, unwrap, `pukAddresses`) over a served chain cut short
     * below the head this device recorded carries the RECORDED head, not the served one —
     * which is what lets the crate refuse it (`puk_head_not_extended`; over UniFFI in
     * packages/crypto `ffi_v3.rs` `a_chain_cut_short_before_a_device_remove_is_refused_on_mobile`).
     */
    @Test
    fun `a PUK request over a chain cut short carries the head this device recorded`() = runTest(testDispatcher) {
        assertTrue(manager().ensureIdentity().isSuccess)
        val full = links.toList()
        val cut = full.take(1)

        val request = Json.parseToJsonElement(manager().pukChainRequestJson(device.user, cut)).jsonObject

        assertEquals(1, request.getValue("links").jsonArray.size)
        val held = request.getValue("heldHead").jsonObject
        assertEquals(2, held.getValue("seq").jsonPrimitive.int)
        assertEquals(full[1].hash, held.getValue("hash").jsonPrimitive.content)
        val refused = runCatching { extendsHeldHead(request, request.getValue("links").jsonArray, verify(request.getValue("links").toString())) }
        assertTrue(refused.exceptionOrNull()?.message.orEmpty().startsWith("puk_head_not_extended"))
    }

    @Test
    fun `with no head recorded no PUK request is built`() = runTest(testDispatcher) {
        val result = runCatching { manager().pukChainRequestJson(device.user, emptyList()) }
        assertTrue(result.exceptionOrNull() is IllegalStateException)
    }

    @Test
    fun `a genesis-only chain this device recorded as its verified head is resumed`() = runTest(testDispatcher) {
        strandAfterGenesis()
        // A build that took the stranded chain as initialised verified it and kept its head.
        store.store(KeystoreService.KEY_SIGCHAIN_HEAD, "${device.user}:1:${links[0].hash}")

        val result = manager().ensureIdentity()

        assertTrue(result.exceptionOrNull()?.toString(), result.isSuccess)
        assertCompleteChain()
    }

    @Test
    fun `a served genesis that does not verify is not extended and gets no PUK`() = runTest(testDispatcher) {
        strandAfterGenesis()
        // The server now serves a genesis naming another X-Wing key: its hash no longer matches.
        val forgedPayload = JsonObject(links[0].payload!!.jsonObject + ("encryptionPubkey" to JsonPrimitive(hex(1216))))
        val forged = links[0].copy(payload = forgedPayload)
        links[0] = forged
        val puksBefore = puks.size

        assertTrue(manager().ensureIdentity().isFailure)

        assertEquals(listOf(forged), links)
        assertEquals(emptyList<DistributePukEnvelopesBodyEnvelope>(), envelopes)
        assertEquals(puksBefore, puks.size)
    }

    @Test
    fun `restoring another identity clears its head and leaves ensureIdentity working`() = runTest(testDispatcher) {
        // Identity A verified its chain on this phone and recorded the head.
        val previous = newDevice("device-previous")
        store.store(KeystoreService.KEY_SIGCHAIN_HEAD, "${previous.user}:3:${hex(32)}")

        // A backup of identity B is restored here and stored as this device's keys.
        store.storeDeviceKeys(encryptedKeysFor(device))

        assertNull(store.retrieve(KeystoreService.KEY_SIGCHAIN_HEAD))
        val result = manager().ensureIdentity()
        assertTrue(result.exceptionOrNull()?.toString(), result.isSuccess)
        assertCompleteChain()
    }

    /**
     * #4036: a same-identity restore loads the backed-up keys under a NEW local device
     * ID (the backup carries none). A chain that stopped after its genesis is still this
     * device's to resume — it is the device by its keys — and the generation-1 envelope
     * is addressed to the ID the chain names for those keys, the one the server
     * authorises and the envelope's AAD binds, never the restored local ID.
     */
    @Test
    fun `a device restored under a new local id resumes its genesis-only chain and its PUK is addressed to the chain's id`() = runTest(testDispatcher) {
        strandAfterGenesis()
        val original = device
        unlock(original.copy(deviceId = "device-restored"))
        store.storeDeviceKeys(encryptedKeysFor(device))

        val result = manager().ensureIdentity()

        assertTrue(result.exceptionOrNull()?.toString(), result.isSuccess)
        assertEquals(listOf("genesis", "puk_epoch"), links.map { it.linkType })
        assertEquals(listOf(original.deviceId to 1), envelopes.map { it.deviceID to it.generation })
        assertEquals(puks.last().getValue("signPubkeyHex"), links[1].payload!!.jsonObject.getValue("signPubkey"))
        // The puk_epoch is signed by the same keys; the server authorises signers by key.
        assertEquals(original.user, links[1].signerPubkey)
        assertEquals("${original.user}:2:${links[1].hash}", store.retrieve(KeystoreService.KEY_SIGCHAIN_HEAD))
    }

    /**
     * #4036: the same restore over a chain that already holds its `puk_epoch` signs
     * nothing and creates no PUK: the stored envelope, at the chain's ID for this
     * device, is the one it opens (the crate's `mobile_puk_unwrap_seed` reads that ID
     * from the chain — `a_restored_device_opens_the_puk_now_and_after_a_rotation`).
     */
    @Test
    fun `a device restored under a new local id over an initialised chain creates no PUK and signs nothing`() = runTest(testDispatcher) {
        assertTrue(manager().ensureIdentity().isSuccess)
        val original = device
        val verified = links.toList()
        unlock(original.copy(deviceId = "device-restored"))
        store.storeDeviceKeys(encryptedKeysFor(device))
        posted.clear()
        clearMocks(cryptoService, answers = false)

        val result = manager().ensureIdentity()

        assertTrue(result.exceptionOrNull()?.toString(), result.isSuccess)
        assertEquals(verified, links)
        assertEquals(emptyList<AppendSigchainLinkBody>(), posted)
        coVerify(exactly = 0) { cryptoService.createInitialPuk(any()) }
        coVerify(exactly = 0) { cryptoService.createSigchainLink(any(), any(), any(), any(), any()) }
        assertEquals(listOf(original.deviceId to 1), envelopes.map { it.deviceID to it.generation })
    }

    /**
     * The rollback guard (#3051) protects that this device never adopts or acts on a chain
     * behind the head it verified — never signs a second genesis over an emptied chain. A
     * server serving an EMPTIED chain after the same identity is restored is a strict
     * prefix of the chain this device holds (#3729): the device re-submits its own verified
     * links, byte for byte, which signs nothing new and never moves the head backwards, and
     * the guard then runs on the re-fetched chain.
     */
    @Test
    fun `restoring the same identity re-submits its own links byte for byte to an emptied chain and signs nothing new`() = runTest(testDispatcher) {
        assertTrue(manager().ensureIdentity().isSuccess)
        val head = store.retrieve(KeystoreService.KEY_SIGCHAIN_HEAD)
        val verified = links.toList()

        store.storeDeviceKeys(encryptedKeysFor(device))

        assertEquals(head, store.retrieve(KeystoreService.KEY_SIGCHAIN_HEAD))
        links.clear()
        posted.clear()
        clearMocks(cryptoService, answers = false)
        val puksBefore = puks.size

        val result = manager().ensureIdentity()

        assertTrue(result.exceptionOrNull()?.toString(), result.isSuccess)
        assertEquals(verified.map { signedFields(it) }, posted.map { signedFields(it) })
        assertEquals(verified.map { signedFields(it) }, links.map { signedFields(it) })
        coVerify(exactly = 0) { cryptoService.createSigchainLink(any(), any(), any(), any(), any()) }
        coVerify(exactly = 0) { cryptoService.userInitPayload() }
        assertEquals(puksBefore, puks.size)
        assertEquals(head, store.retrieve(KeystoreService.KEY_SIGCHAIN_HEAD))
    }

    @Test
    fun `a server behind on its own chain gets exactly the lost link back`() = runTest(testDispatcher) {
        assertTrue(manager().ensureIdentity().isSuccess)
        val verified = links.toList()
        // The server is restored to a backup taken after the genesis only.
        links.retainAll { it.seqNo == 1 }
        posted.clear()
        clearMocks(cryptoService, answers = false)

        val result = manager().ensureIdentity()

        assertTrue(result.exceptionOrNull()?.toString(), result.isSuccess)
        assertEquals(listOf(signedFields(verified[1])), posted.map { signedFields(it) })
        assertEquals(verified.map { signedFields(it) }, links.map { signedFields(it) })
        coVerify(exactly = 0) { cryptoService.createSigchainLink(any(), any(), any(), any(), any()) }
        assertCompleteChain()
    }

    @Test
    fun `a server that accepts the re-submission but keeps nothing is refused and nothing new is signed`() = runTest(testDispatcher) {
        assertResubmissionLostIsRefused(kept = 0)
    }

    @Test
    fun `a server still behind the head after the re-submission is refused and nothing new is signed`() = runTest(testDispatcher) {
        // It keeps the genesis and loses the puk_epoch: a genesis-only chain behind the head,
        // which must not be "resumed" with a newly signed puk_epoch.
        assertResubmissionLostIsRefused(kept = 1)
    }

    /**
     * The server loses the whole chain, then answers the re-submission 201 while keeping
     * only [kept] of the links: the re-fetched chain is still behind the head this device
     * verified, so identity setup is refused — head unchanged, nothing signed, no PUK.
     */
    private suspend fun assertResubmissionLostIsRefused(kept: Int) {
        assertTrue(manager().ensureIdentity().isSuccess)
        val head = store.retrieve(KeystoreService.KEY_SIGCHAIN_HEAD)
        val verified = links.toList()
        links.clear()
        posted.clear()
        keepAppends = kept
        clearMocks(cryptoService, answers = false)
        val puksBefore = puks.size

        val result = manager().ensureIdentity()

        assertTrue(result.isFailure)
        assertTrue(result.exceptionOrNull()?.message, result.exceptionOrNull()?.message?.contains("does not extend the head this device verified") == true)
        // Only this device's own verified links were sent, once each: nothing newly signed.
        assertEquals(verified.map { signedFields(it) }, posted.map { signedFields(it) })
        coVerify(exactly = 0) { cryptoService.createSigchainLink(any(), any(), any(), any(), any()) }
        coVerify(exactly = 0) { cryptoService.createInitialPuk(any()) }
        assertEquals(puksBefore, puks.size)
        assertEquals(head, store.retrieve(KeystoreService.KEY_SIGCHAIN_HEAD))
        assertEquals(verified.take(kept).map { signedFields(it) }, links.map { signedFields(it) })
    }

    @Test
    fun `a held link altered since it was verified is refused by the crate and never sent`() = runTest(testDispatcher) {
        assertTrue(manager().ensureIdentity().isSuccess)
        val head = store.retrieve(KeystoreService.KEY_SIGCHAIN_HEAD)
        // The held record's puk_epoch now names another PUK: its hash no longer covers it.
        val held = Json.parseToJsonElement(store.retrieve(org.llamenos.hotline.hub.OwnUserChain.KEY_OWN_USER_CHAIN)!!).jsonObject
        val heldLinks = held.getValue("links").jsonArray
        val epoch = heldLinks[1].jsonObject
        val altered = JsonObject(epoch + ("payload" to JsonObject(epoch.getValue("payload").jsonObject + ("generation" to JsonPrimitive(2)))))
        store.store(org.llamenos.hotline.hub.OwnUserChain.KEY_OWN_USER_CHAIN, JsonObject(held + ("links" to JsonArray(listOf(heldLinks[0], altered)))).toString())
        links.retainAll { it.seqNo == 1 }
        posted.clear()
        clearMocks(cryptoService, answers = false)

        val result = manager().ensureIdentity()

        assertTrue(result.isFailure)
        assertEquals(emptyList<AppendSigchainLinkBody>(), posted)
        assertEquals(1, links.size)
        coVerify(exactly = 0) { cryptoService.createSigchainLink(any(), any(), any(), any(), any()) }
        assertEquals(head, store.retrieve(KeystoreService.KEY_SIGCHAIN_HEAD))
    }

    @Test
    fun `a served chain that is shorter AND different is refused and nothing is re-submitted over it`() = runTest(testDispatcher) {
        assertTrue(manager().ensureIdentity().isSuccess)
        val head = store.retrieve(KeystoreService.KEY_SIGCHAIN_HEAD)
        val forged = links[0].copy(hash = "f".repeat(64))
        links.clear()
        links += forged
        posted.clear()
        clearMocks(cryptoService, answers = false)

        val result = manager().ensureIdentity()

        assertTrue(result.isFailure)
        assertEquals(emptyList<AppendSigchainLinkBody>(), posted)
        assertEquals(listOf(forged), links)
        coVerify(exactly = 0) { cryptoService.createSigchainLink(any(), any(), any(), any(), any()) }
        assertEquals(head, store.retrieve(KeystoreService.KEY_SIGCHAIN_HEAD))
    }

    /**
     * [chain] re-signed from its genesis with [timestamp]: the same links, the same
     * user and device, every hash recomputed — a chain that verifies but forks from
     * [chain] at seq 1.
     */
    private fun forkedFromGenesis(chain: List<SigchainResponseLink>, timestamp: String): List<SigchainResponseLink> {
        var prev: String? = null
        return chain.mapIndexed { i, l ->
            val ts = if (i == 0) timestamp else l.timestamp
            val h = entryHash(l.seqNo.toLong(), prev, ts, l.signerDeviceID, l.signerPubkey, l.payload.toString())
            l.copy(timestamp = ts, prevHash = prev, hash = h).also { prev = h }
        }
    }

    /**
     * #4047 (F1): the chain re-fetched after this device's own `puk_epoch` append is
     * recorded only if it extends the head this device holds. A server that answers
     * the re-fetch with a fork — a valid chain of the same user that does not carry
     * the held genesis — is refused, and the held head stays where it was.
     */
    @Test
    fun `a re-fetch after the puk_epoch append that forks from the held head is not recorded`() = runTest(testDispatcher) {
        coEvery { apiService.getSigchain(any()) } answers {
            val served = links.toList()
            if (served.any { it.linkType == SigchainLinkType.PukEpoch.value }) {
                forkedFromGenesis(served, "2026-12-24T00:00:00Z").let { SigchainResponse(links = it) }
            } else {
                SigchainResponse(links = served)
            }
        }

        val result = manager().ensureIdentity()

        assertTrue(result.isFailure)
        assertTrue(
            result.exceptionOrNull()?.message,
            result.exceptionOrNull()?.message.orEmpty().contains("does not extend the head this device verified"),
        )
        // The fork verifies on its own: only the held head refuses it.
        verify(cryptoLinksJson(forkedFromGenesis(links, "2026-12-24T00:00:00Z")))
        assertEquals("${device.user}:1:${links[0].hash}", store.retrieve(KeystoreService.KEY_SIGCHAIN_HEAD))
    }

    /** Replace every stored envelope with another sealed to [d] at its address: it opens, to another seed. */
    private fun swapStoredEnvelopes(d: Device) {
        val strayCt = hex(48)
        val strayState = buildJsonObject {
            put("generation", 1)
            put("signPubkeyHex", hex(32))
            put("dhPubkeyHex", hex(32))
        }
        sealed[strayCt] = Sealed(d.x25519, d.deviceId, strayState)
        val swapped = envelopes.map { it.copy(envelope = SharedAuthorEnvelope(ct = strayCt, enc = hex(32))) }
        envelopes.clear()
        envelopes.addAll(swapped)
    }

    /**
     * #4086: the check holds nothing between runs. The claim lands but the read after it
     * fails, so the claiming process never checks; the stored envelope is then swapped. The
     * next process — a restart — still finds the envelope does not open to the claim.
     */
    @Test
    fun `a restart between the claim and the check still reports a swapped envelope`() = runTest(testDispatcher) {
        var reads = 0
        coEvery { apiService.getSigchain(any()) } answers {
            // The read after the puk_epoch append (the third read) fails.
            if (++reads == 3) throw java.io.IOException("offline")
            SigchainResponse(links = links.toList())
        }
        assertTrue(manager().ensureIdentity().isFailure)
        assertEquals(listOf("genesis", "puk_epoch"), links.map { it.linkType })
        coEvery { apiService.getSigchain(any()) } answers { SigchainResponse(links = links.toList()) }
        swapStoredEnvelopes(device)

        val restarted = manager()
        val result = restarted.ensureIdentity()

        assertTrue(result.exceptionOrNull()?.toString(), result.exceptionOrNull() is PukEnvelopeMismatchException)
        assertTrue(restarted.setupState.value != DeviceRegistrationManager.SetupState.COMPLETE)
    }

    /**
     * #4086: a device restored from a backup did not seal the envelope it finds, and checks
     * it all the same: the genuine one at the chain's ID passes, a swapped one is reported,
     * and so is none at all.
     */
    @Test
    fun `a restored device checks the envelope it did not seal and reports a swapped or missing one`() = runTest(testDispatcher) {
        assertTrue(manager().ensureIdentity().isSuccess)
        val original = device
        unlock(original.copy(deviceId = "device-restored"))
        store.storeDeviceKeys(encryptedKeysFor(device))

        val genuine = manager().ensureIdentity()
        assertTrue(genuine.exceptionOrNull()?.toString(), genuine.isSuccess)
        coVerify { apiService.getPukEnvelope(original.deviceId) }

        swapStoredEnvelopes(original)
        val swapped = manager().ensureIdentity().exceptionOrNull()
        assertTrue(swapped?.toString(), swapped is PukEnvelopeMismatchException)
        assertTrue((swapped as PukEnvelopeMismatchException).detail.contains("not the ones the chain claims"))

        envelopes.clear()
        val missing = manager().ensureIdentity().exceptionOrNull()
        assertTrue(missing?.toString(), missing is PukEnvelopeMismatchException)
    }

    /** The fields a link is signed and chained over, as sent or as stored. */
    private fun signedFields(l: SigchainResponseLink) =
        listOf(l.seqNo, l.linkType, l.payload, l.signature, l.prevHash, l.hash, l.signerDeviceID, l.signerPubkey, l.timestamp)

    private fun signedFields(b: AppendSigchainLinkBody) =
        listOf(b.seqNo, b.linkType.value, b.payload, b.signature, b.prevHash, b.hash, b.signerDeviceID, b.signerPubkey, b.timestamp)

    private fun encryptedKeysFor(d: Device) = EncryptedDeviceKeys(
        kdfVersion = 2u,
        salt = hex(16),
        argon2MCost = 65_536u,
        argon2TCost = 3u,
        argon2PCost = 4u,
        nonce = hex(24),
        ciphertext = hex(96),
        state = DeviceKeyState(d.deviceId, d.user, d.x25519, d.kem),
    )
}

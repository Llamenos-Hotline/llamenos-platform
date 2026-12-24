package org.llamenos.hotline.crypto

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.hub.HubChainService

/**
 * `packages/crypto/tests/fixtures/v2/hub-chain.json` and `recovery.json` (#2963;
 * wire spec §6.2) through this app's production reader: [CryptoService.hubChainCall]
 * over JNI, the call [HubChainService] verifies every served chain with. Each
 * positive yields the crate's head and state hash; each negative — the forked pair,
 * the revoked-admin race, a server-substituted epoch pk, `migration: 1`, … — fails
 * with its closed rejection code ([HubChainService.rejectionCode]), never merely
 * an error.
 */
@RunWith(AndroidJUnit4::class)
class HubChainVectorTest {

    private fun load(name: String): JsonObject =
        InstrumentationRegistry.getInstrumentation().context.assets
            .open(name).bufferedReader()
            .use { Json.parseToJsonElement(it.readText()).jsonObject }

    private val hubChain = load("hub-chain.json")
    private val recovery = load("recovery.json")

    private fun verifyRequest(c: JsonObject): String {
        val chain = hubChain.getValue("chain").jsonArray
        val links = chain.take(c.getValue("prefix").jsonPrimitive.int) + c.getValue("append").jsonArray
        return buildJsonObject {
            put("op", "verify")
            put("links", JsonArray(links))
            put("userChains", hubChain.getValue("userChains"))
            c["anchor"]?.let { put("anchor", it) }
        }.toString()
    }

    private fun codeOf(request: String): String = runBlocking {
        try {
            CryptoService().hubChainCall(request)
            "no-error"
        } catch (e: CryptoException) {
            HubChainService.rejectionCode(e)
        }
    }

    @Test
    fun hubChainPositivesYieldTheCratesHeadAndState() = runBlocking {
        val positives = hubChain.getValue("positives").jsonArray
        assertEquals(31, positives.size)
        for (p in positives.map { it.jsonObject }) {
            val answer = Json.parseToJsonElement(CryptoService().hubChainCall(verifyRequest(p))).jsonObject
            val expect = p.getValue("expect").jsonObject
            assertEquals(p.getValue("name").toString(), expect.getValue("stateHash"), answer.getValue("stateHash"))
            assertEquals(p.getValue("name").toString(), expect.getValue("head"), answer.getValue("head"))
        }
    }

    @Test
    fun hubChainNegativesFailWithTheirCode() {
        val negatives = hubChain.getValue("negatives").jsonArray
        assertEquals(48, negatives.size)
        for (n in negatives.map { it.jsonObject }) {
            assertEquals(
                n.getValue("name").toString(),
                n.getValue("expect").jsonPrimitive.content,
                codeOf(verifyRequest(n)),
            )
        }
    }

    @Test
    fun recoveryVectorsOpenAndFailByCode() = runBlocking {
        fun request(c: JsonObject) = buildJsonObject {
            put("op", "verifySigchain")
            put("links", c.getValue("chain"))
            put("userChains", recovery.getValue("userChains"))
            put("hubChains", recovery.getValue("hubChains"))
            put("hubAnchors", c.getValue("hubAnchors"))
        }.toString()
        for (p in recovery.getValue("positives").jsonArray.map { it.jsonObject }) {
            val state = Json.parseToJsonElement(CryptoService().hubChainCall(request(p))).jsonObject
            assertEquals(p.getValue("expect").jsonObject.getValue("activeDevicePubkeys"), state.getValue("activeDevicePubkeys"))
        }
        val negatives = recovery.getValue("negatives").jsonArray
        assertEquals(8, negatives.size)
        for (n in negatives.map { it.jsonObject }) {
            val code = codeOf(request(n))
            if (code == "no-error") fail("${n.getValue("name")} was accepted")
            assertEquals(n.getValue("name").toString(), n.getValue("expect").jsonPrimitive.content, code)
        }
    }

    /**
     * `hub-invite.json` (#3142): every signed invite record opens, or fails with its
     * closed code, through `verifyInvite` — the call [HubChainService.verifyInviteRecords]
     * makes.
     */
    @Test
    fun hubInviteVectorsOpenAndFailByCode() = runBlocking {
        val invite = load("hub-invite.json")
        fun request(c: JsonObject) = buildJsonObject {
            put("op", "verifyInvite")
            put("invite", c.getValue("invite"))
            put("links", invite.getValue("chain"))
            put("userChains", invite.getValue("userChains"))
            c["code"]?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.let { put("code", it) }
        }.toString()
        val positives = invite.getValue("positives").jsonArray
        assertEquals(2, positives.size)
        for (p in positives.map { it.jsonObject }) {
            val answer = Json.parseToJsonElement(CryptoService().hubChainCall(request(p))).jsonObject
            val expect = p.getValue("expect").jsonObject
            assertEquals(p.getValue("name").toString(), expect.getValue("inviter"), answer.getValue("inviter"))
            assertEquals(p.getValue("name").toString(), expect.getValue("bundles"), answer.getValue("bundles"))
            assertEquals(p.getValue("name").toString(), expect.getValue("inviteCodeHash"), answer.getValue("inviteCodeHash"))
        }
        val negatives = invite.getValue("negatives").jsonArray
        assertEquals(7, negatives.size)
        for (n in negatives.map { it.jsonObject }) {
            assertEquals(n.getValue("name").toString(), n.getValue("expect").jsonPrimitive.content, codeOf(request(n)))
        }
    }

    /**
     * The format-2 keyring fixtures (#2961, #3247; wire spec §6.1) through this app's
     * production keyring calls over JNI — `mobileV2` (what [CryptoService.v2Call] calls), and
     * `mobileV2SealTier` / `mobileV2OpenTier` for a tier's content — as the
     * fixture's device: every step's exact answer, every refusal's closed code.
     * Desktop's `v2_vectors_through_the_v2_call_command` is the same replay.
     */
    @Test
    fun keyringVectorsReplayThroughMobileV2() = runBlocking {
        for (name in listOf("sealed-document", "group-grant", "index-key", "thread-key")) {
            val f = load("$name.json")
            val device = f.getValue("device").jsonObject
            fun seed(k: String) = fixtureHexToBytes(device.getValue(k).jsonPrimitive.content)
            val svc = unlockFixtureDevice("v2-$name", seed("signingSeed"), seed("encryptionSeed"), seed("kemSeed"))
            try {
                val user = f.getValue("user").jsonPrimitive.content
                val steps = f.getValue("steps").jsonArray.map { it.jsonObject }
                assertTrue("$name carries its steps", steps.size > 2)
                for (s in steps) {
                    val step = "$name: ${s.getValue("name").jsonPrimitive.content}"
                    val op = s.getValue("op").jsonPrimitive.content
                    val fields = s.getValue("request").jsonObject.mapValues { (_, v) -> resolved(f, v) }
                    // A tier's content crosses as bytes (#3247): the step's `plaintextHex` is
                    // the byte argument, and an opened tier's bytes the `{plaintextHex}` answer.
                    val answer = runCatching {
                        when (op) {
                            "sealTier" -> org.llamenos.core.mobileV2SealTier(
                                JsonObject(fields - "plaintextHex").toString(),
                                fixtureHexToBytes(fields.getValue("plaintextHex").jsonPrimitive.content),
                            )
                            "openTier" -> {
                                val opened = org.llamenos.core.mobileV2OpenTier(JsonObject(fields).toString())
                                JsonObject(mapOf("plaintextHex" to JsonPrimitive(opened.joinToString("") { "%02x".format(it) }))).toString()
                            }
                            else -> org.llamenos.core.mobileV2(user, JsonObject(fields + ("op" to JsonPrimitive(op))).toString())
                        }
                    }
                    val want = s["expect"]
                    if (want != null) {
                        val got = answer.getOrElse { throw AssertionError("$step failed: ${it.message}", it) }
                        assertEquals(step, withoutAlertDetail(want), withoutAlertDetail(Json.parseToJsonElement(got)))
                    } else {
                        val err = answer.exceptionOrNull() ?: throw AssertionError("$step must fail")
                        assertEquals(step, s.getValue("expectCode").jsonPrimitive.content, keyringCode(err))
                    }
                }
            } finally {
                svc.lock()
            }
        }
    }

    /**
     * thread-key.json's `plaintext` (#4035), computed here apart from the crate: a signed
     * generation's tier plaintext is `sk ‖ SHA-256(signing message ‖ signer ‖
     * u16be(len(signerUser)) ‖ signerUser)`, and the three refusals it names are
     * `adoptThread` steps [keyringVectorsReplayThroughMobileV2] replays to `decryption_failed`.
     */
    @Test
    fun threadKeyPlaintextVectorMatchesItsFormula() {
        val f = load("thread-key.json")
        val p = f.getValue("plaintext").jsonObject
        fun hex(k: String) = fixtureHexToBytes(p.getValue(k).jsonPrimitive.content)
        val user = p.getValue("signerUser").jsonPrimitive.content.toByteArray(Charsets.UTF_8)
        val digest = java.security.MessageDigest.getInstance("SHA-256")
        digest.update(hex("signingMessageHex"))
        digest.update(hex("signer"))
        digest.update(byteArrayOf((user.size shr 8).toByte(), (user.size and 0xff).toByte()))
        digest.update(user)
        val commitment = digest.digest()
        assertTrue("the commitment", commitment.contentEquals(hex("commitmentHex")))
        val plaintext = hex("plaintextHex")
        assertEquals(64, plaintext.size)
        assertTrue("the key, then the commitment", plaintext.copyOfRange(32, 64).contentEquals(commitment))
        val refusals = p.getValue("refusals").jsonArray.map { it.jsonPrimitive.content }
        assertEquals(3, refusals.size)
        val steps = f.getValue("steps").jsonArray.map { it.jsonObject }
        for (name in refusals) {
            val step = steps.firstOrNull { it["name"]?.jsonPrimitive?.contentOrNull == name }
                ?: throw AssertionError("$name is a step")
            assertEquals(name, "adoptThread", step.getValue("op").jsonPrimitive.content)
            assertEquals(name, "decryption_failed", step.getValue("expectCode").jsonPrimitive.content)
        }
    }

    /** A request value `$member` names the fixture's top-level `member`. */
    private fun resolved(f: JsonObject, v: JsonElement): JsonElement {
        val text = (v as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
        return if (text != null && text.startsWith("$")) f.getValue(text.substring(1)) else v
    }

    /** An alert's `detail` is prose, never compared (as on desktop). */
    private fun withoutAlertDetail(v: JsonElement): JsonElement {
        val o = v as? JsonObject ?: return v
        val alerts = o["alerts"] as? JsonArray ?: return v
        return JsonObject(
            o + ("alerts" to JsonArray(alerts.map { a -> JsonObject(a.jsonObject + ("detail" to JsonPrimitive(""))) })),
        )
    }

    /** The closed code of a keyring refusal (`CryptoError::code`). */
    private fun keyringCode(e: Throwable): String = when (e) {
        is org.llamenos.core.CryptoException.InvalidFormat,
        is org.llamenos.core.CryptoException.HexException,
        is org.llamenos.core.CryptoException.InvalidCiphertext,
        is org.llamenos.core.CryptoException.InvalidNonce,
        is org.llamenos.core.CryptoException.InvalidEphemeralKey,
        is org.llamenos.core.CryptoException.InvalidPublicKey,
        is org.llamenos.core.CryptoException.InvalidSecretKey -> "invalid_format"
        is org.llamenos.core.CryptoException.DecryptionFailed -> "decryption_failed"
        is org.llamenos.core.CryptoException.V2Rejected,
        is org.llamenos.core.CryptoException.HubChainRejected ->
            Regex("""(?:v2|hub chain) rejected \(([a-z_0-9]+)\)""").find(e.message ?: "")?.groupValues?.get(1) ?: "invalid_input"
        else -> "invalid_input"
    }
}

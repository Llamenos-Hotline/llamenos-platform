package org.llamenos.hotline.helpers

import java.security.SecureRandom

/**
 * Keys for steps that need a value *shaped like* a key, not one that means anything.
 *
 * A key-shaped literal in a committed test is a secret-scanner finding and says nothing the
 * generated value does not: the step wants "a well-formed 63-character signing key", so it gets a
 * fresh one per run.
 */
object TestKeys {
    private const val CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
    private val GENERATOR = intArrayOf(0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3)

    /** A well-formed `nsec1…` (BIP-173 bech32, 32 random bytes): 63 characters, valid checksum. */
    fun randomSigningKeyBech32(random: SecureRandom = SecureRandom()): String {
        val secret = ByteArray(32).also(random::nextBytes)
        return bech32Encode("nsec", toFiveBitGroups(secret))
    }

    private fun toFiveBitGroups(bytes: ByteArray): IntArray {
        val out = ArrayList<Int>()
        var acc = 0
        var bits = 0
        for (b in bytes) {
            acc = (acc shl 8) or (b.toInt() and 0xff)
            bits += 8
            while (bits >= 5) {
                bits -= 5
                out.add((acc shr bits) and 31)
            }
            acc = acc and ((1 shl bits) - 1)
        }
        if (bits > 0) out.add((acc shl (5 - bits)) and 31)
        return out.toIntArray()
    }

    private fun polymod(values: IntArray): Int {
        var chk = 1
        for (v in values) {
            val top = chk ushr 25
            chk = ((chk and 0x1ffffff) shl 5) xor v
            for (i in 0 until 5) if ((top ushr i) and 1 == 1) chk = chk xor GENERATOR[i]
        }
        return chk
    }

    private fun bech32Encode(hrp: String, data: IntArray): String {
        val hrpExpanded = IntArray(hrp.length * 2 + 1)
        hrp.forEachIndexed { i, c ->
            hrpExpanded[i] = c.code shr 5
            hrpExpanded[i + hrp.length + 1] = c.code and 31
        }
        val mod = polymod(hrpExpanded + data + IntArray(6)) xor 1
        val checksum = IntArray(6) { (mod ushr (5 * (5 - it))) and 31 }
        return hrp + "1" + (data + checksum).joinToString("") { CHARSET[it].toString() }
    }
}

package org.llamenos.hotline.util

/**
 * A Signal username: a nickname of 3 to 32 letters, digits and underscores that does not start
 * with a digit, a dot, and at least two digits. We reach people on Signal by username only,
 * never by phone number (#4281). Same rule as `packages/protocol/schemas/signal-username.ts`.
 */
object SignalUsername {
    private val PATTERN = Regex("@?[A-Za-z_][A-Za-z0-9_]{2,31}\\.(?:0[1-9]|[1-9][0-9]{1,9})")

    /** The one spelling a username is sent under, or null when [raw] is not a username. */
    fun normalize(raw: String): String? =
        raw.trim().takeIf(PATTERN::matches)?.removePrefix("@")?.lowercase()
}

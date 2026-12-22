package org.llamenos.hotline.logging

import org.llamenos.hotline.api.ApiException
import java.util.Collections
import java.util.IdentityHashMap

/**
 * All a release build may say about an exception (#3916): its class, as [name], plus the
 * HTTP status for [ApiException]. Never its message.
 */
internal fun Throwable.releaseDescription(name: String = javaClass.name): String =
    if (this is ApiException) "$name HTTP $code" else name

/**
 * A stand-in for an exception that holds only what a release build may record (#3916):
 * [toString] is the original's [releaseDescription], the stack frames are the original's,
 * and every cause and suppressed exception is a stand-in too. It has no message, so nothing
 * that prints it (`printStackTrace`, `Log`, Android's crash handler) can print the original's.
 */
internal class RedactedThrowable private constructor(private val description: String) : Throwable() {

    override fun toString(): String = description

    companion object {
        /** A stand-in for [original] and its whole cause and suppressed chain. */
        fun of(original: Throwable): RedactedThrowable =
            copy(original, Collections.newSetFromMap(IdentityHashMap()))

        /**
         * What to use if [of] itself fails, as it can when memory has run out. Make it
         * before it is needed.
         */
        fun unavailable(): RedactedThrowable =
            RedactedThrowable("Exception details unavailable").apply { stackTrace = emptyArray() }

        /** [seen] ends a circular chain: an exception is copied only where it first appears. */
        private fun copy(original: Throwable, seen: MutableSet<Throwable>): RedactedThrowable {
            seen.add(original)
            val copy = RedactedThrowable(original.releaseDescription())
            copy.stackTrace = original.stackTrace
            original.cause?.let { if (it !in seen) copy.initCause(copy(it, seen)) }
            for (suppressed in original.suppressed) {
                if (suppressed !in seen) copy.addSuppressed(copy(suppressed, seen))
            }
            return copy
        }
    }
}

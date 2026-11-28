package org.llamenos.hotline.ui.settings

import org.llamenos.protocol.SharedCallPreference

/**
 * What the Profile and Call Preference sections of [SettingsScreen] render, hoisted into a plain
 * data class (same convention as [BiometricSectionState]) so the screen stays a pure composable.
 *
 * Every value is the SERVER's record of this volunteer (`GET /api/auth/me`), never a local copy:
 * the number shown is the number the organisation would dial (#2193).
 */
data class CallPreferenceState(
    /** Still waiting on the first answer from the server. */
    val loading: Boolean = true,
    /** The server could not be asked. Nothing below is known; the sections offer a retry. */
    val loadFailed: Boolean = false,
    val name: String = "",
    /** The E.164 number the organisation holds for this volunteer; empty when none is held. */
    val phone: String = "",
    val callPreference: SharedCallPreference = SharedCallPreference.Phone,
    /** Whether the deployment can ring this app (SIP). `browser` and `both` are offered only when it can. */
    val inAppAvailable: Boolean = false,
    /** A change is in flight; the controls are disabled until the server answers. */
    val saving: Boolean = false,
    /** The last save was refused or failed. Cleared by the next attempt. */
    val saveFailed: Boolean = false,
) {
    /** `phone` and `both` dial the personal number; with none held, those choices ring nobody. */
    val phoneRingsNobody: Boolean
        get() = phone.isBlank() && callPreference != SharedCallPreference.Browser
}

/** User-driven events from the Profile and Call Preference sections, bubbled up to the ViewModel. */
sealed interface CallPreferenceEvent {
    data class SelectPreference(val preference: SharedCallPreference) : CallPreferenceEvent

    /** Save display name and phone. A blank phone clears the number the organisation holds. */
    data class SaveProfile(val name: String, val phone: String) : CallPreferenceEvent

    data object ClearPhone : CallPreferenceEvent

    data object Retry : CallPreferenceEvent
}

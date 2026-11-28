package org.llamenos.hotline.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import org.llamenos.hotline.R
import org.llamenos.protocol.SharedCallPreference

/**
 * "How should calls reach you?" — the body of the Call Preference section.
 *
 * The three choices are the server's `phone` / `browser` / `both` (`users.call_preference`);
 * on a phone `browser` means "this app" (SIP), so it is labelled that way. The in-app choices are
 * disabled, never hidden, while the deployment cannot ring the app, with the reason shown: a
 * volunteer must be able to see that the only way they are reachable is on their personal phone.
 */
@Composable
internal fun CallPreferenceOptions(
    state: CallPreferenceState,
    onEvent: (CallPreferenceEvent) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
            text = stringResource(R.string.settings_call_preference_description),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        if (state.loading) return@Column
        if (state.loadFailed) {
            Text(
                text = stringResource(R.string.common_error),
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.testTag("call-preference-load-error"),
            )
            TextButton(
                onClick = { onEvent(CallPreferenceEvent.Retry) },
                modifier = Modifier.testTag("call-preference-retry"),
            ) { Text(stringResource(R.string.common_retry)) }
            return@Column
        }

        if (!state.inAppAvailable) {
            Text(
                text = stringResource(R.string.settings_call_pref_app_unavailable),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.testTag("call-preference-in-app-unavailable"),
            )
        }

        Column(Modifier.selectableGroup()) {
            CallPreferenceOption(
                tag = "call-preference-phone",
                preference = SharedCallPreference.Phone,
                title = stringResource(R.string.settings_call_pref_phone),
                description = stringResource(R.string.settings_call_pref_phone_desc),
                state = state,
                enabled = true,
                onEvent = onEvent,
            )
            CallPreferenceOption(
                tag = "call-preference-app",
                preference = SharedCallPreference.Browser,
                title = stringResource(R.string.settings_call_pref_app),
                description = stringResource(R.string.settings_call_pref_app_desc),
                state = state,
                enabled = state.inAppAvailable,
                onEvent = onEvent,
            )
            CallPreferenceOption(
                tag = "call-preference-both",
                preference = SharedCallPreference.Both,
                title = stringResource(R.string.settings_call_pref_app_and_phone),
                description = stringResource(R.string.settings_call_pref_app_and_phone_desc),
                state = state,
                enabled = state.inAppAvailable,
                onEvent = onEvent,
            )
        }

        if (state.phoneRingsNobody) {
            Text(
                text = stringResource(R.string.settings_call_pref_phone_needs_number),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.testTag("call-preference-needs-number"),
            )
        }
    }
}

@Composable
private fun CallPreferenceOption(
    tag: String,
    preference: SharedCallPreference,
    title: String,
    description: String,
    state: CallPreferenceState,
    enabled: Boolean,
    onEvent: (CallPreferenceEvent) -> Unit,
) {
    val interactive = enabled && !state.saving
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .selectable(
                selected = state.callPreference == preference,
                enabled = interactive,
                role = Role.RadioButton,
                onClick = { onEvent(CallPreferenceEvent.SelectPreference(preference)) },
            )
            .padding(vertical = 4.dp)
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(selected = state.callPreference == preference, onClick = null, enabled = interactive)
        Column(Modifier.padding(start = 12.dp)) {
            Text(text = title, style = MaterialTheme.typography.bodyLarge)
            Text(
                text = description,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

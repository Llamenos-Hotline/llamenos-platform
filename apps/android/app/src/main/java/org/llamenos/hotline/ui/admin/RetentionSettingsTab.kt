package org.llamenos.hotline.ui.admin

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import org.llamenos.hotline.ui.components.PrivateOutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import org.llamenos.hotline.R

@Composable
fun RetentionSettingsTab(
    viewModel: AdminViewModel,
    modifier: Modifier = Modifier,
) {
    val uiState by viewModel.uiState.collectAsState()

    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(16.dp),
    ) {
        Text(
            text = stringResource(R.string.retention_description),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        Spacer(Modifier.height(16.dp))

        if (uiState.isLoadingRetention && uiState.retentionCategories.isEmpty()) {
            CircularProgressIndicator(
                modifier = Modifier.testTag("retention-loading"),
            )
        } else {
            uiState.retentionCategories.forEach { category ->
                RetentionCategoryCard(
                    entry = category,
                    enabled = uiState.canEditRetention,
                    onDaysChange = { text ->
                        viewModel.updateRetentionDays(category.category, text)
                    },
                )
                Spacer(Modifier.height(12.dp))
            }

            Spacer(Modifier.height(16.dp))

            Button(
                onClick = { viewModel.saveRetentionSettings() },
                enabled = uiState.canSaveRetention,
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("save-retention-button"),
            ) {
                Text(stringResource(R.string.action_save))
            }

            if (uiState.retentionError != null) {
                Spacer(Modifier.height(12.dp))
                Card(
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("retention-error"),
                    colors = CardDefaults.cardColors(
                        containerColor = MaterialTheme.colorScheme.errorContainer,
                    ),
                ) {
                    Text(
                        text = uiState.retentionError ?: "",
                        modifier = Modifier.padding(16.dp),
                        color = MaterialTheme.colorScheme.onErrorContainer,
                    )
                }
            }
        }
    }
}

@Composable
private fun RetentionCategoryCard(
    entry: RetentionCategoryEntry,
    enabled: Boolean,
    onDaysChange: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val categoryName = entry.category.value

    Card(
        modifier = modifier
            .fillMaxWidth()
            .testTag("retention-category-$categoryName"),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceVariant,
        ),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
        ) {
            Text(
                text = stringResource(entry.labelRes),
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
            )

            Spacer(Modifier.height(8.dp))

            // The server has no "no purge" state and owns the floor: it refuses a value below it.
            PrivateOutlinedTextField(
                value = entry.daysText,
                onValueChange = onDaysChange,
                enabled = enabled,
                label = { Text(stringResource(R.string.retention_retention_days)) },
                isError = entry.days == null,
                supportingText = if (entry.days == null) {
                    { Text(stringResource(R.string.retention_invalid_days)) }
                } else {
                    null
                },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                singleLine = true,
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("retention-days-$categoryName"),
            )
        }
    }
}

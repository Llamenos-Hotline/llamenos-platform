package org.llamenos.hotline.model

import org.llamenos.protocol.CustomFieldsBodyField
import org.llamenos.protocol.SharedContext
import org.llamenos.protocol.SharedCustomFieldDefinitionType

// ── Custom field types ──────────────────────────────────────────────────────
// These are now imported directly from the protocol-generated types.
// CustomFieldDef is a backward-compat alias for CustomFieldDefinition.
// FieldValidation is aliased to SharedCustomFieldDefinitionValidation.

typealias CustomFieldDef = org.llamenos.protocol.CustomFieldDefinition
typealias FieldValidation = org.llamenos.protocol.SharedCustomFieldDefinitionValidation

/**
 * The whole stored field as `PUT /settings/custom-fields` takes it. The write replaces the
 * list, so a field is sent with every setting it has: one left out is removed (#4320).
 */
fun CustomFieldDef.toBodyField() = CustomFieldsBodyField(
    context = context,
    editableByUsers = editableByUsers,
    id = id,
    label = label,
    name = name,
    required = required,
    type = type,
    visibleToUsers = visibleToUsers,
    allowedMIMETypes = allowedMIMETypes,
    maxFiles = maxFiles?.toInt(),
    maxFileSize = maxFileSize?.toInt(),
    options = options,
    order = order.toInt(),
    validation = validation,
)

/** What the custom-field dialog's controls set. Every other setting of a stored field is left as it is. */
data class CustomFieldEdit(
    val label: String,
    val type: SharedCustomFieldDefinitionType,
    val context: SharedContext,
    val required: Boolean,
    val visibleToUsers: Boolean,
    val editableByUsers: Boolean,
    val options: List<String>?,
) {
    /** The field to save: this edit applied to [stored], or a new field at [position]. */
    fun bodyField(stored: CustomFieldDef?, position: Int): CustomFieldsBodyField =
        stored?.toBodyField()?.copy(
            label = label,
            type = type,
            context = context,
            required = required,
            visibleToUsers = visibleToUsers,
            editableByUsers = editableByUsers,
            options = options,
        ) ?: CustomFieldsBodyField(
            context = context,
            editableByUsers = editableByUsers,
            label = label,
            name = customFieldSlug(label),
            required = required,
            type = type,
            visibleToUsers = visibleToUsers,
            options = options,
            order = position,
        )
}

/** The stored name of a new field: its label lower-cased, runs of anything else collapsed to a hyphen. */
internal fun customFieldSlug(label: String): String =
    label.lowercase().replace(Regex("[^a-z0-9]+"), "-").trim('-')

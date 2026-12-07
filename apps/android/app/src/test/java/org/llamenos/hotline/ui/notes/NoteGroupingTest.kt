package org.llamenos.hotline.ui.notes

import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test
import org.llamenos.hotline.model.CustomFieldDef
import org.llamenos.hotline.model.CustomFieldDefinitionType
import org.llamenos.protocol.SharedContext

/** How the notes list puts notes together: one group per call or conversation, and a card's field badges. */
class NoteGroupingTest {

    private fun note(id: String, callId: String? = null, conversationId: String? = null) = DecryptedNote(
        id = id,
        text = id,
        fields = null,
        authorPubkey = "aa".repeat(32),
        callId = callId,
        conversationId = conversationId,
        createdAt = "2026-12-05T10:00:00.000Z",
        updatedAt = null,
    )

    @Test
    fun `notes about one call share a group, in the order the newest of each appears`() {
        val groups = groupNotes(
            listOf(
                note("n1", callId = "call-a"),
                note("n2", callId = "call-b"),
                note("n3", callId = "call-a"),
                note("n4", conversationId = "chat-a"),
                note("n5"),
                note("n6"),
            ),
        )

        assertEquals(
            listOf(listOf("n1", "n3"), listOf("n2"), listOf("n4"), listOf("n5"), listOf("n6")),
            groups.map { group -> group.notes.map { it.id } },
        )
        assertEquals(listOf("call-a", "call-b", null, null, null), groups.map { it.callId })
        assertEquals(listOf(null, null, "chat-a", null, null), groups.map { it.conversationId })
        assertEquals("group keys must be unique for the lazy list", groups.size, groups.map { it.key }.toSet().size)
    }

    private fun field(name: String, label: String, order: Double) = CustomFieldDef(
        id = name,
        name = name,
        label = label,
        type = CustomFieldDefinitionType.Text,
        required = false,
        visibleToUsers = true,
        editableByUsers = true,
        context = SharedContext.All,
        order = order,
        createdAt = "2026-12-05T10:00:00.000Z",
    )

    @Test
    fun `a card badges each value a visible definition names, labelled and in definition order`() {
        val badges = fieldBadges(
            fields = mapOf(
                "severity" to JsonPrimitive("High"),
                "priority" to JsonPrimitive("Low"),
                "blank" to JsonPrimitive(""),
                // No definition the user may see: never badged.
                "internal" to JsonPrimitive("secret"),
            ),
            definitions = listOf(field("severity", "Severity", 1.0), field("priority", "Priority Level", 0.0), field("blank", "Blank", 2.0)),
        )

        assertEquals(listOf("priority" to "Priority Level: Low", "severity" to "Severity: High"), badges)
    }
}

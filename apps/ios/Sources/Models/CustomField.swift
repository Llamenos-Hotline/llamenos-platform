import Foundation

// MARK: - Custom field UI extensions
// Custom field definitions decode to generated `ProtocolCustomFieldDefinition`
// (GET /api/settings/custom-fields — the whole stored row, see
// `customFieldDefinitionSchema`) and are written back as generated
// `CustomFieldsBodyField` (PUT). The PUT replaces the whole list, so a field is
// sent with every setting it has: one left out is removed (#4320).

// `ProtocolCustomFieldDefinition` carries the server `id` column, so it
// satisfies `Identifiable` with no client-side key.
extension ProtocolCustomFieldDefinition: Identifiable {
    /// Whether the field is required.
    var isRequired: Bool { fieldRequired }

    /// Definition order.
    var orderOrZero: Int { Int(order) }

    /// Readable-order init for previews and tests; quicktype emits the
    /// memberwise init in alphabetical field order.
    init(name: String, label: String, type: SharedCustomFieldDefinitionType,
         required: Bool, options: [String]? = nil, order: Double = 0,
         context: SharedContext = .callNotes,
         visibleToUsers: Bool = true, editableByUsers: Bool = true,
         validation: SharedCustomFieldDefinitionValidation? = nil,
         id: String = "", createdAt: String = "",
         maxFiles: Double? = nil, maxFileSize: Double? = nil,
         allowedMimeTypes: [String]? = nil) {
        self.init(allowedMIMETypes: allowedMimeTypes, context: context,
                  createdAt: createdAt, editableByUsers: editableByUsers,
                  id: id, label: label, maxFiles: maxFiles, maxFileSize: maxFileSize,
                  name: name, options: options, order: order,
                  fieldRequired: required, type: type, validation: validation,
                  visibleToUsers: visibleToUsers)
    }

    /// The whole stored field as the PUT takes it.
    var bodyField: CustomFieldsBodyField {
        CustomFieldsBodyField(
            allowedMIMETypes: allowedMIMETypes, context: context, editableByUsers: editableByUsers,
            id: id, label: label, maxFiles: maxFiles.map { Int($0) },
            maxFileSize: maxFileSize.map { Int($0) }, name: name, options: options, order: Int(order),
            fieldRequired: fieldRequired, type: type, validation: validation,
            visibleToUsers: visibleToUsers
        )
    }
}

// MARK: - Editor state

/// What the custom-field editor's controls set. Every other setting of a stored
/// field is left as it is.
struct CustomFieldEdit: Equatable {
    var label = ""
    var type: SharedCustomFieldDefinitionType = .text
    var context: SharedContext = .callNotes
    var isRequired = false
    var visibleToUsers = true
    var options: [String] = []

    /// A new field's controls.
    init() {}

    /// The controls showing `field`.
    init(_ field: ProtocolCustomFieldDefinition) {
        label = field.label
        type = field.type
        context = field.context
        isRequired = field.fieldRequired
        visibleToUsers = field.visibleToUsers
        options = field.options ?? []
    }

    /// The field to save: this edit applied to `stored`, or a new field at `position`.
    func bodyField(over stored: ProtocolCustomFieldDefinition?, position: Int) -> CustomFieldsBodyField {
        let kept = stored?.bodyField
        return CustomFieldsBodyField(
            allowedMIMETypes: kept?.allowedMIMETypes, context: context,
            editableByUsers: kept?.editableByUsers ?? true, id: kept?.id, label: label,
            maxFiles: kept?.maxFiles, maxFileSize: kept?.maxFileSize,
            name: kept?.name ?? Self.name(for: label), options: type == .select ? options : nil,
            order: kept?.order ?? position, fieldRequired: isRequired, type: type,
            validation: kept?.validation, visibleToUsers: visibleToUsers
        )
    }

    /// The name a new field's values are stored under, from its label.
    private static func name(for label: String) -> String {
        label.lowercased()
            .replacingOccurrences(of: " ", with: "_")
            .filter { $0.isLetter || $0.isNumber || $0 == "_" }
    }
}

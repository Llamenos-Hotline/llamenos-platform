import Foundation

// MARK: - HubValueCrypting

/// The hub-vocabulary seal/open surface the tag screens need (#2961): a value is
/// one `hub`-tier document sealed to the hub's `members` group, its epoch secrets
/// held in Rust. A protocol so tests can substitute a double.
protocol HubValueCrypting {
    func sealHubValue<T: Encodable>(hubId: String, type: GroupKeysService.HubValueType, docId: String, value: T) throws -> HubTier
    func openHubValue<T: Decodable>(_ type: T.Type, hubId: String, valueType: GroupKeysService.HubValueType, docId: String, sealed: StoredSealedTier) -> T?
}

extension GroupKeysService: HubValueCrypting {}

/// A tag's sealed value (`{ label, category }`), the shape desktop seals.
struct TagValue: Codable, Sendable, Equatable {
    let label: String
    let category: String?
}

// MARK: - DecryptedTag

/// A tag with its sealed value opened for display. When this device holds no
/// epoch that opens it yet ("waiting for an admin to finish setup"), the label
/// is the tag's plaintext slug and `readable` is false.
struct DecryptedTag: Identifiable, Sendable {
    let id: String
    /// URL-safe slug (server-visible identifier).
    let name: String
    let label: String
    let color: String
    let category: String?
    let createdAt: String
    let readable: Bool

    init(id: String, name: String, color: String, createdAt: String, value: TagValue?) {
        self.id = id
        self.name = name
        self.color = color
        self.createdAt = createdAt
        label = value?.label ?? name
        category = value?.category
        readable = value != nil
    }
}

// MARK: - TagsViewModel

/// `@MainActor` because this is `@Observable` state that SwiftUI reads on the main thread.
/// Unannotated, the `async` loaders wrote `isLoading`, `tags`… from the global executor while a
/// view body read them (Thread Sanitizer reports the race on `isLoading`), and an Observation
/// write that lands while a body is being evaluated is never delivered. Network calls still
/// suspend off the main thread inside the API service; only the state changes are pinned
/// here. Same defect class as #1918, #2049 and `ReportsViewModel`.
@MainActor
@Observable
final class TagsViewModel {
    private let tagsAPI: TagsAPIServiceProtocol
    private let crypto: any HubValueCrypting
    private let refreshKeyring: (String) async throws -> Void
    private let hubIdProvider: () -> String?

    var tags: [DecryptedTag] = []
    private(set) var load = ScreenLoad()
    /// Why the last action failed. A failed read is ``load``'s, so the list is never
    /// shown as having no tags (#4310).
    var errorMessage: String?

    var isLoading: Bool { load.isLoading }
    var phase: ListPhase { load.phase(isEmpty: tags.isEmpty) }

    /// `refreshKeyring` re-verifies a hub's chain and adopts the grants made to this
    /// device since (`HubChainService.refreshKeyring`), and throws unless the chain
    /// verifies. A list opens what that adopted; a create seals to the `members`
    /// group's epoch as of that verification — not as of whenever the keyring last
    /// happened to load the hub, which may predate this device's grant or a rotation.
    init(
        tagsAPI: TagsAPIServiceProtocol,
        crypto: any HubValueCrypting,
        refreshKeyring: @escaping (String) async throws -> Void,
        hubIdProvider: @escaping () -> String?
    ) {
        self.tagsAPI = tagsAPI
        self.crypto = crypto
        self.refreshKeyring = refreshKeyring
        self.hubIdProvider = hubIdProvider
    }

    /// Open one tag's sealed value in `hubId`.
    private func decrypt(_ id: String, name: String, color: String, createdAt: String, sealed: StoredSealedTier, hubId: String) -> DecryptedTag {
        let value = crypto.openHubValue(TagValue.self, hubId: hubId, valueType: .tag, docId: id, sealed: sealed)
        return DecryptedTag(id: id, name: name, color: color, createdAt: createdAt, value: value)
    }

    /// Tags grouped by decrypted category for picker display.
    /// The uncategorized group sorts last and uses the localized fallback.
    var groupedByCategory: [(category: String, tags: [DecryptedTag])] {
        let uncategorized = NSLocalizedString("tags_uncategorized", comment: "General")
        var groups: [String: [DecryptedTag]] = [:]
        for tag in tags {
            groups[tag.category ?? uncategorized, default: []].append(tag)
        }
        return groups
            .map { (category: $0.key, tags: $0.value.sorted { $0.label < $1.label }) }
            .sorted { lhs, rhs in
                if lhs.category == uncategorized { return false }
                if rhs.category == uncategorized { return true }
                return lhs.category < rhs.category
            }
    }

    func loadTags() async {
        let (ticket, hubChanged) = load.begin(hubId: hubIdProvider())
        if hubChanged {
            tags = []
            errorMessage = nil
        }
        guard let hubId = ticket.hubId else {
            _ = load.finish(ticket, failure: TagsViewModelError.noActiveHub.localizedDescription)
            return
        }
        // A chain that does not verify opens nothing new; the keyring keeps what it
        // held, and each tag it cannot open shows its slug ("waiting for an admin").
        try? await refreshKeyring(hubId)
        do {
            let listed = try await tagsAPI.listTags(hubId: hubId)
            guard load.finish(ticket, failure: nil) else { return }
            tags = listed.map {
                decrypt($0.id, name: $0.name, color: $0.color, createdAt: $0.createdAt, sealed: $0.sealed, hubId: hubId)
            }
        } catch {
            _ = load.finish(ticket, failure: error.localizedDescription)
        }
    }

    /// Slug for a display label, matching the desktop `useCreateTag` mutation:
    /// lowercase, whitespace to dashes, strip anything outside [a-z0-9-].
    static func slugify(_ label: String) -> String {
        label
            .lowercased()
            .replacingOccurrences(of: "\\s+", with: "-", options: .regularExpression)
            .replacingOccurrences(of: "[^a-z0-9-]", with: "", options: .regularExpression)
    }

    @discardableResult
    func createTag(label: String, color: String, category: String?) async throws -> DecryptedTag {
        guard let hubId = hubIdProvider() else { throw TagsViewModelError.noActiveHub }
        let trimmed = label.trimmingCharacters(in: .whitespaces)
        let trimmedCategory = category?.trimmingCharacters(in: .whitespaces)
        let value = TagValue(label: trimmed, category: trimmedCategory.flatMap { $0.isEmpty ? nil : $0 })
        // Lowercase: the sealed value binds the id under the identifier profile (wire spec §2.1).
        let id = UUID().uuidString.lowercased()
        let sealed: HubTier
        do {
            try await refreshKeyring(hubId)
            sealed = try crypto.sealHubValue(hubId: hubId, type: .tag, docId: id, value: value)
        } catch {
            throw TagsViewModelError.noHubKey
        }
        let created = try await tagsAPI.createTag(hubId: hubId, id: id, name: Self.slugify(trimmed), color: color, sealed: sealed)
        let decrypted = decrypt(created.id, name: created.name, color: created.color, createdAt: created.createdAt, sealed: created.sealed, hubId: hubId)
        tags.append(decrypted)
        tags.sort { $0.label < $1.label }
        return decrypted
    }

    /// Deletes a tag, saying so on this screen when it cannot.
    func removeTag(_ tagId: String) async {
        errorMessage = nil
        do {
            try await deleteTag(tagId)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func deleteTag(_ tagId: String) async throws {
        guard let hubId = hubIdProvider() else { throw TagsViewModelError.noActiveHub }
        _ = try await tagsAPI.deleteTag(hubId: hubId, tagId: tagId)
        tags.removeAll { $0.id == tagId }
    }
}

enum TagsViewModelError: Error, LocalizedError {
    case noHubKey
    case noActiveHub

    var errorDescription: String? {
        switch self {
        case .noHubKey: NSLocalizedString("error_no_hub_key", comment: "Hub key not available")
        case .noActiveHub: NSLocalizedString("error_no_hub_selected", comment: "No hub selected")
        }
    }
}

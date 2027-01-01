import Foundation
import Testing
@testable import Llamenos

final class MockTagsAPIService: TagsAPIServiceProtocol {
    var listTagsResult: Result<[Llamenos.Tag], Error> = .success([])
    var createTagResult: Result<TagResponse, Error>?
    var deleteTagResult: Result<TagDeleteResponse, Error> = .success(TagDeleteResponse(removedFromContacts: 0))
    var lastCreateArgs: (id: String, name: String, color: String, sealed: HubTier)?
    var lastDeletedTagId: String?
    var lastHubIds: [String] = []

    func listTags(hubId: String) async throws -> [Llamenos.Tag] {
        lastHubIds.append(hubId)
        switch listTagsResult {
        case .success(let tags): return tags
        case .failure(let error): throw error
        }
    }

    func createTag(hubId: String, id: String, name: String, color: String, sealed: HubTier) async throws -> TagResponse {
        lastHubIds.append(hubId)
        lastCreateArgs = (id: id, name: name, color: color, sealed: sealed)
        if let result = createTagResult {
            switch result {
            case .success(let response): return response
            case .failure(let error): throw error
            }
        }
        throw URLError(.unsupportedURL)
    }

    func updateTag(hubId: String, tagId: String, color: String?, sealed: HubTier?) async throws -> TagResponse {
        throw URLError(.unsupportedURL)
    }

    func deleteTag(hubId: String, tagId: String) async throws -> TagDeleteResponse {
        lastHubIds.append(hubId)
        lastDeletedTagId = tagId
        switch deleteTagResult {
        case .success(let response): return response
        case .failure(let error): throw error
        }
    }
}

/// Records each keyring refresh (`HubChainService.refreshKeyring`) and how many values had
/// been sealed when it ran, so a test can tell a refresh before the seal from one after.
final class KeyringRefreshRecorder: @unchecked Sendable {
    struct ChainUnverified: Error {}
    var fails = false
    private(set) var hubs: [String] = []
    private(set) var sealsBefore: [Int] = []
    private let crypto: StubHubValueCrypto

    init(crypto: StubHubValueCrypto) { self.crypto = crypto }

    func refresh(_ hubId: String) throws {
        hubs.append(hubId)
        sealsBefore.append(crypto.sealed.count)
        if fails { throw ChainUnverified() }
    }
}

@MainActor
struct TagsViewModelTests {

    private static let stored = StoredSealedTier(blob: String(repeating: "ab", count: 542), format: 2, headers: [], tier: 4)

    private func makeViewModel(
        _ mock: MockTagsAPIService, crypto: StubHubValueCrypto, activeHubId: String?,
        keyring: KeyringRefreshRecorder? = nil
    ) -> TagsViewModel {
        let keyring = keyring ?? KeyringRefreshRecorder(crypto: crypto)
        return TagsViewModel(
            tagsAPI: mock, crypto: crypto,
            refreshKeyring: { try keyring.refresh($0) },
            hubIdProvider: { activeHubId }
        )
    }

    private func makeTag(id: String = "tag-1", name: String = "urgent", color: String = "#ef4444") -> Llamenos.Tag {
        Llamenos.Tag(color: color, createdAt: "2026-01-01T00:00:00Z", createdBy: "admin", hubID: "hub-1", id: id, name: name, sealed: Self.stored)
    }

    private func makeTagResponse(id: String = "tag-1", name: String = "urgent", color: String = "#ef4444") -> TagResponse {
        TagResponse(color: color, createdAt: "2026-01-01T00:00:00Z", createdBy: "admin", hubID: "hub-1", id: id, name: name, sealed: Self.stored)
    }

    @Test func loadTagsOpensEachTagAsATagDocumentOfTheActiveHub() async {
        let crypto = StubHubValueCrypto()
        crypto.opened = TagValue(label: "Urgent", category: "Care")
        let mock = MockTagsAPIService()
        mock.listTagsResult = .success([makeTag()])
        let vm = makeViewModel(mock, crypto: crypto, activeHubId: "tags-load")
        await vm.loadTags()
        #expect(vm.tags.count == 1)
        #expect(vm.tags[0].id == "tag-1")
        #expect(vm.tags[0].label == "Urgent")
        #expect(vm.tags[0].category == "Care")
        #expect(vm.tags[0].readable)
        #expect(vm.isLoading == false)
        #expect(mock.lastHubIds == ["tags-load"])
        #expect(crypto.openedRequests == ["tags-load/tag/tag-1"])
    }

    @Test func loadTagsShowsTheSlugWhenThisDeviceHoldsNoEpoch() async {
        let mock = MockTagsAPIService()
        mock.listTagsResult = .success([makeTag()])
        // "Waiting for an admin to finish setup": the slug, never the sealed blob.
        let vm = makeViewModel(mock, crypto: StubHubValueCrypto(), activeHubId: "tags-no-key")
        await vm.loadTags()
        #expect(vm.tags[0].label == "urgent")
        #expect(vm.tags[0].label != Self.stored.blob)
        #expect(vm.tags[0].category == nil)
        #expect(vm.tags[0].readable == false)
    }

    @Test func tagsAreHubScopedSoNoActiveHubSendsNothing() async {
        // Tags are mounted only at /api/hubs/:hubId/tags: with no hub there is no valid path.
        let mock = MockTagsAPIService()
        mock.listTagsResult = .success([makeTag()])
        let vm = makeViewModel(mock, crypto: StubHubValueCrypto(), activeHubId: nil)
        await vm.loadTags()
        #expect(vm.load.failure != nil)
        #expect(vm.tags.isEmpty)
        #expect(vm.isLoading == false)
        await #expect(throws: TagsViewModelError.self) { try await vm.deleteTag("tag-1") }
        #expect(mock.lastHubIds.isEmpty)
    }

    @Test func slugifyMatchesTheDesktopSlug() {
        #expect(TagsViewModel.slugify("Urgent Care") == "urgent-care")
        #expect(TagsViewModel.slugify("Multiple   Spaces") == "multiple-spaces")
        // Characters outside [a-z0-9-] are dropped, not dashed (desktop `useCreateTag`).
        #expect(TagsViewModel.slugify("Suivi médical") == "suivi-mdical")
    }

    @Test func createTagSealsTheWholeValueUnderALowercaseIdAndTrimsTheSlug() async throws {
        let crypto = StubHubValueCrypto()
        let mock = MockTagsAPIService()
        mock.createTagResult = .success(makeTagResponse(id: "tag-new", name: "padded"))
        let vm = makeViewModel(mock, crypto: crypto, activeHubId: "tags-create")

        let result = try await vm.createTag(label: "  Padded  ", color: "#3b82f6", category: " Care ")

        #expect(result.id == "tag-new")
        let args = try #require(mock.lastCreateArgs)
        #expect(args.name == "padded")
        // The id the seal binds is the id the body carries, in the identifier profile.
        #expect(args.id == args.id.lowercased())
        let seal = try #require(crypto.sealed.first)
        #expect(seal.hubId == "tags-create")
        #expect(seal.type == .tag)
        #expect(seal.docId == args.id)
        #expect(try JSONDecoder().decode(TagValue.self, from: seal.json) == TagValue(label: "Padded", category: "Care"))
        #expect(args.sealed.blob == StubHubValueCrypto.tier.blob)
        #expect(vm.tags.count == 1)
        #expect(mock.lastHubIds == ["tags-create"])
    }

    @Test func createTagThrowsWhenItCannotBeSealed() async {
        let mock = MockTagsAPIService()
        let crypto = StubHubValueCrypto()
        crypto.sealFails = true
        // No active hub, and an active hub whose `members` epoch this device does not hold.
        for activeHubId in [nil, "tags-no-key"] as [String?] {
            let vm = makeViewModel(mock, crypto: crypto, activeHubId: activeHubId)
            await #expect(throws: TagsViewModelError.self) {
                try await vm.createTag(label: "Test", color: "#000", category: nil)
            }
        }
        #expect(mock.lastCreateArgs == nil)
    }

    @Test func createTagReverifiesTheHubBeforeSealingSoAGrantMadeSinceCounts() async throws {
        // A grant made after the keyring last loaded the hub reaches this device only
        // through a verification; the seal must come after one, in the tag's own hub.
        let crypto = StubHubValueCrypto()
        let keyring = KeyringRefreshRecorder(crypto: crypto)
        let mock = MockTagsAPIService()
        mock.createTagResult = .success(makeTagResponse(id: "tag-new", name: "fresh"))
        let vm = makeViewModel(mock, crypto: crypto, activeHubId: "tags-refresh", keyring: keyring)

        try await vm.createTag(label: "Fresh", color: "#3b82f6", category: nil)

        #expect(keyring.hubs == ["tags-refresh"])
        #expect(keyring.sealsBefore == [0], "The hub was re-verified only after the value was sealed")
        #expect(crypto.sealed.count == 1)
    }

    @Test func createTagRefusesAndSealsNothingWhenTheChainDoesNotVerify() async {
        let crypto = StubHubValueCrypto()
        let keyring = KeyringRefreshRecorder(crypto: crypto)
        keyring.fails = true
        let mock = MockTagsAPIService()
        mock.createTagResult = .success(makeTagResponse())
        let vm = makeViewModel(mock, crypto: crypto, activeHubId: "tags-forked", keyring: keyring)

        await #expect(throws: TagsViewModelError.noHubKey) {
            try await vm.createTag(label: "Test", color: "#000", category: nil)
        }
        #expect(crypto.sealed.isEmpty)
        #expect(mock.lastCreateArgs == nil)
        #expect(vm.tags.isEmpty)
    }

    @Test func loadTagsReverifiesTheHubFirstAndStillListsWhenItCannot() async {
        let crypto = StubHubValueCrypto()
        crypto.opened = TagValue(label: "Urgent", category: nil)
        let keyring = KeyringRefreshRecorder(crypto: crypto)
        let mock = MockTagsAPIService()
        mock.listTagsResult = .success([makeTag()])
        let vm = makeViewModel(mock, crypto: crypto, activeHubId: "tags-reverify", keyring: keyring)

        await vm.loadTags()
        #expect(keyring.hubs == ["tags-reverify"])
        #expect(vm.tags.map(\.label) == ["Urgent"])

        // An unverifiable chain opens nothing new, but the list is still the server's list.
        keyring.fails = true
        await vm.loadTags()
        #expect(keyring.hubs == ["tags-reverify", "tags-reverify"])
        #expect(vm.tags.count == 1)
        #expect(vm.errorMessage == nil)
    }

    @Test func aListThatCouldNotBeReadIsNotAHubWithNoTags() async {
        let mock = MockTagsAPIService()
        mock.listTagsResult = .failure(URLError(.notConnectedToInternet))
        let vm = makeViewModel(mock, crypto: StubHubValueCrypto(), activeHubId: "tags-fail")
        await vm.loadTags()
        #expect(vm.tags.isEmpty)
        #expect(vm.phase != .empty)
        #expect(vm.phase == .failed(URLError(.notConnectedToInternet).localizedDescription))

        // The retry that succeeds is the only thing that says there are none.
        mock.listTagsResult = .success([])
        await vm.loadTags()
        #expect(vm.phase == .empty)
    }

    @Test func aRefusedDeleteKeepsTheTagAndSaysWhy() async {
        let mock = MockTagsAPIService()
        mock.listTagsResult = .success([makeTag()])
        mock.deleteTagResult = .failure(URLError(.notConnectedToInternet))
        let vm = makeViewModel(mock, crypto: StubHubValueCrypto(), activeHubId: "tags-delete-refused")
        await vm.loadTags()

        await vm.removeTag("tag-1")

        #expect(vm.tags.map(\.id) == ["tag-1"])
        #expect(vm.errorMessage != nil)
    }

    @Test func deleteTagRemovesItFromTheList() async throws {
        let mock = MockTagsAPIService()
        mock.listTagsResult = .success([makeTag()])
        let vm = makeViewModel(mock, crypto: StubHubValueCrypto(), activeHubId: "tags-delete")
        await vm.loadTags()
        #expect(vm.tags.count == 1)
        try await vm.deleteTag("tag-1")
        #expect(mock.lastDeletedTagId == "tag-1")
        #expect(mock.lastHubIds == ["tags-delete", "tags-delete"])
        #expect(vm.tags.isEmpty)
    }
}

import Foundation

// MARK: - TagsAPIServiceProtocol

protocol TagsAPIServiceProtocol {
    func listTags(hubId: String) async throws -> [Tag]
    func createTag(hubId: String, id: String, name: String, color: String, sealed: HubTier) async throws -> TagResponse
    func updateTag(hubId: String, tagId: String, color: String?, sealed: HubTier?) async throws -> TagResponse
    func deleteTag(hubId: String, tagId: String) async throws -> TagDeleteResponse
}

// MARK: - TagsAPIService

/// API service for hub tags (sealed to the hub's `members` group — see TagsViewModel for the crypto half).
/// Wire types are the generated protocol types (`Tag`, `TagResponse`, `CreateTagBody`, …).
/// Tags are mounted only under `/api/hubs/:hubId/tags`, so every call names its hub
/// explicitly via `APIService.hubPath` — `hp()` would fall back to the unmounted bare
/// `/api/tags` when no hub is active.
/// `Tag` is the element type of `TagListResponse.tags`; quicktype names it from the
/// property (`tags` → `Tag`), not `TagListResponseTag` — see `generated/swift/Types.swift`.
@Observable
final class TagsAPIService: TagsAPIServiceProtocol, @unchecked Sendable {
    private let apiService: APIService

    init(apiService: APIService) {
        self.apiService = apiService
    }

    func listTags(hubId: String) async throws -> [Tag] {
        let response: TagListResponse = try await apiService.request(
            method: "GET",
            path: APIService.hubPath(hubId, "/api/tags")
        )
        return response.tags
    }

    func createTag(hubId: String, id: String, name: String, color: String, sealed: HubTier) async throws -> TagResponse {
        let body = CreateTagBody(color: color, id: id, name: name, sealed: sealed)
        return try await apiService.request(
            method: "POST",
            path: APIService.hubPath(hubId, "/api/tags"),
            body: body
        )
    }

    /// A nil field is omitted from the PATCH body (left unchanged). `sealed` is the
    /// whole `{ label, category }` value under a fresh DEK (D5), never a patch.
    func updateTag(hubId: String, tagId: String, color: String?, sealed: HubTier?) async throws -> TagResponse {
        let body = UpdateTagBody(color: color, sealed: sealed)
        return try await apiService.request(
            method: "PATCH",
            path: APIService.hubPath(hubId, "/api/tags/\(tagId)"),
            body: body
        )
    }

    func deleteTag(hubId: String, tagId: String) async throws -> TagDeleteResponse {
        try await apiService.request(
            method: "DELETE",
            path: APIService.hubPath(hubId, "/api/tags/\(tagId)")
        )
    }
}

import Foundation
@testable import Llamenos

/// A `HubValueCrypting` double for view-model tests: the crate's seal and open
/// are exercised by the v2 vectors and GroupKeysService itself. `opened` is what
/// every open returns (nil = "this device holds no epoch for it"); seals return
/// a fixed tier and record what was sealed.
final class StubHubValueCrypto: HubValueCrypting, @unchecked Sendable {
    var opened: Any?
    var sealFails = false
    private(set) var openedRequests: [String] = []
    private(set) var sealed: [(hubId: String, type: GroupKeysService.HubValueType, docId: String, json: Data)] = []

    static let tier = HubTier(blob: String(repeating: "cd", count: 542), headers: [], tier: 4)

    struct SealRefused: Error {}

    func sealHubValue<T: Encodable>(hubId: String, type: GroupKeysService.HubValueType, docId: String, value: T) throws -> HubTier {
        if sealFails { throw SealRefused() }
        sealed.append((hubId: hubId, type: type, docId: docId, json: try JSONEncoder().encode(value)))
        return Self.tier
    }

    func openHubValue<T: Decodable>(_ type: T.Type, hubId: String, valueType: GroupKeysService.HubValueType, docId: String, sealed: StoredSealedTier) -> T? {
        openedRequests.append("\(hubId)/\(valueType.rawValue)/\(docId)")
        return opened as? T
    }
}

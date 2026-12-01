import Foundation
import Testing
@testable import Llamenos

/// What the group-keys banner says for a hub (#2961): a refused grant by its closed
/// code first, then "waiting for an admin" only for a hub the keyring has loaded and
/// holds no epoch in.
@Suite("Group-keys notice")
struct GroupKeysNoticeTests {
    private static let refused = GroupKeysService.KeyAlert(hub: "h", group: "g", epoch: 1, code: "grant_pk_mismatch", detail: "")

    @Test func aRefusedGrantComesFirstByItsDistinctCodes() {
        #expect(
            GroupKeysNotice.of(alerts: [Self.refused, Self.refused], loaded: true, held: [])
                == .grantRefused(count: 2, codes: ["grant_pk_mismatch"])
        )
    }

    @Test func aLoadedHubWithNoEpochIsWaitingForAnAdmin() {
        #expect(GroupKeysNotice.of(alerts: [], loaded: true, held: []) == .waitingForAdmin)
    }

    @Test func aHubTheKeyringHasNotLoadedIsNotAHubWithoutKeys() {
        #expect(GroupKeysNotice.of(alerts: [], loaded: false, held: []) == nil)
    }

    @Test func aHubWithAnEpochSaysNothing() {
        #expect(GroupKeysNotice.of(alerts: [], loaded: true, held: [.init(group: "g", epoch: 1)]) == nil)
    }
}

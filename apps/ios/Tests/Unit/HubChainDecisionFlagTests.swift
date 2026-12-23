import Testing
@testable import Llamenos

@Suite("Hub-chain role-write outcomes")
struct HubChainDecisionFlagTests {
    @Test func aPartialRevokeFollowedByAnEmptyDecisionKeepsRotationDue() {
        let revoked = HubChainService.DecisionFlag()
        revoked.set(true)
        revoked.set(false)
        #expect(revoked.value)
    }

    @Test func aPartialFirstMemberGrantFollowedByAnEmptyDecisionKeepsRotationDue() {
        let granted = HubChainService.DecisionFlag()
        granted.set(true)
        granted.set(false)
        #expect(granted.value)
    }
}

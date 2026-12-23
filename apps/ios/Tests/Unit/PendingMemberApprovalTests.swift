import Foundation
import Testing
@testable import Llamenos

/// Who may be signed in to a hub, and on whose decision (#3142, #3247): no job signs a
/// pending member in, whatever the role, and an approval holds only for the roles as the
/// admin's device verified them.
@Suite("Pending-member approval")
struct PendingMemberApprovalTests {
    private static let member = String(repeating: "b", count: 64)
    private static let inviter = String(repeating: "c", count: 64)
    private static let code = String(repeating: "1", count: 64)

    private static func pending(bundles: [String]) -> HubPendingMember {
        let head = ChainHead(hash: String(repeating: "2", count: 64), seq: 1)
        let invite = SignedHubInvite(
            anchor: head, bundles: bundles, hub: "h", inviteCodeHash: code, inviter: inviter,
            inviterDevice: inviter, inviterUserHead: head, sig: "00"
        )
        return HubPendingMember(bundles: bundles, createdAt: "", invitedBy: inviter, invites: [invite], pubkey: member)
    }

    private static func verdict(_ bundles: [String]) -> HubChainService.InviteVerified {
        .init(hub: "h", inviter: inviter, inviteCodeHash: code, bundles: bundles)
    }

    private static func state(_ bundles: [String: [String]]) throws -> HubChainState {
        let defined = bundles.map { ["bundle": $0.key, "permissions": $0.value, "permsHash": ""] as [String: Any] }
        let json: [String: Any] = [
            "bootstrap": 0, "bundles": defined, "connectors": [], "founder": "f", "groups": [],
            "head": ["seq": 1, "hash": "00"], "hub": "h", "members": [], "rotations": [], "userHeads": [],
        ]
        return try JSONDecoder().decode(HubChainState.self, from: JSONSerialization.data(withJSONObject: json))
    }

    @Test func aPlainRoleWaitsForAnAdminLikeAStrongOne() {
        for bundles in [["role-volunteer"], ["role-hub-admin"]] {
            let review = AdminJobRunner.decide(
                member: Self.pending(bundles: bundles), verdicts: [Self.verdict(bundles)], holders: [Self.code: 1]
            )
            #expect(review.decision == .approval(bundles: bundles))
            #expect(review.inviters == [Self.inviter])
        }
        #expect(!AdminJobRunner.defaultJobs.map(\.id).contains("sign-pending-members"))
    }

    @Test func aRefusedMissingOrReplayedRecordIsUnverified() {
        let member = Self.pending(bundles: ["role-volunteer"])
        #expect(AdminJobRunner.decide(member: member, verdicts: [nil], holders: [Self.code: 1]).decision == .unverified)
        #expect(AdminJobRunner.decide(member: member, verdicts: [], holders: [:]).decision == .unverified)
        let replayed = AdminJobRunner.decide(member: member, verdicts: [Self.verdict(["role-volunteer"])], holders: [Self.code: 2])
        #expect(replayed.decision == .unverified)
    }

    @Test func aRoleRedefinedSinceTheReviewIsNoLongerTheOneApproved() throws {
        let reviewed = try Self.state(["role-volunteer": ["calls:answer"], "role-other": []])
        let roles = ["role-volunteer"]
        #expect(!AdminJobRunner.redefined(roles, from: reviewed, to: try Self.state(["role-volunteer": ["calls:answer"]])))
        #expect(AdminJobRunner.redefined(roles, from: reviewed, to: try Self.state(["role-volunteer": ["calls:answer", "notes:read-all"]])))
        #expect(AdminJobRunner.redefined(roles, from: reviewed, to: try Self.state([:])))
    }
}

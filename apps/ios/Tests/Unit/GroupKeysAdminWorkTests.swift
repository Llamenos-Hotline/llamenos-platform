import XCTest
@testable import Llamenos

/// A mobile-only hub's admin is told who could not be granted, which groups await a
/// rotation and what is still to be re-wrapped (#3247 review, invariant 4) — desktop's
/// admin lines. Android's `HubChainRemovalRotationTest` holds the job-side cases.
final class GroupKeysAdminWorkTests: XCTestCase {
    private func unreachable(_ user: String, _ reason: String) -> GroupKeysService.Unreachable {
        GroupKeysService.Unreachable(group: "g", epoch: 2, user: user, reason: reason)
    }

    func testNothingUnfinishedSaysNothing() {
        XCTAssertNil(GroupKeysNotice.adminWork(nil), "no job has run here on this device")
        XCTAssertNil(GroupKeysNotice.adminWork(GroupKeysService.PendingWork()))
    }

    func testEachStallIsCountedByItsReason() {
        let member = String(repeating: "b", count: 64)
        var work = GroupKeysService.PendingWork()
        work.unreachable = [
            unreachable(member, GroupKeysNotice.noDeviceKey),
            // The same member, another group: one member waiting, not two.
            GroupKeysService.Unreachable(group: "h", epoch: 1, user: member, reason: GroupKeysNotice.noDeviceKey),
            unreachable("", GroupKeysNotice.escrowRotated),
            unreachable(String(repeating: "c", count: 64), "grant_rkey_inactive"),
        ]
        work.rewrapPending = 3
        XCTAssertEqual(
            GroupKeysNotice.adminWork(work),
            .adminWork(.init(
                waitingMembers: 1, escrowRotated: 1, refused: 1, refusedCodes: ["grant_rkey_inactive"],
                rotationPending: 0, rewrapPending: 3
            ))
        )
    }

    func testAnAdminLineIsShownForEveryStall() {
        let lines = GroupKeysBanner.adminLines(.init(
            waitingMembers: 1, escrowRotated: 1, refused: 2, refusedCodes: ["grant_rkey_inactive"],
            rotationPending: 1, rewrapPending: 3
        ))
        XCTAssertEqual(lines.count, 5)
        XCTAssertTrue(GroupKeysBanner.adminLines(.init(
            waitingMembers: 0, escrowRotated: 0, refused: 0, refusedCodes: [], rotationPending: 1, rewrapPending: 0
        )).count == 1)
    }

    func testTheCratesUnreachableListIsReadWithAnEmptyUserForTheEscrowKey() throws {
        let answer: [String: Any] = [
            "grants": [],
            "unreachable": [
                ["group": "g", "epoch": 2, "user": "", "reason": "escrow_rotated"],
                ["group": "g", "epoch": 2, "reason": "no_device_key"],
            ],
        ]
        XCTAssertEqual(
            try GroupKeysService.unreachable(of: answer),
            [unreachable("", "escrow_rotated"), unreachable("", "no_device_key")]
        )
        XCTAssertEqual(try GroupKeysService.unreachable(of: ["grants": []]), [])
    }
}

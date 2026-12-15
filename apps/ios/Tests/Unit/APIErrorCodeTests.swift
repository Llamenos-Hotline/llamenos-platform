import XCTest
@testable import Llamenos

/// Which 409 is a lost head race (#3661, #3247). Only `chain_head_moved` is re-decided;
/// every other 409 is a refusal on the write's merits, and retrying it is wrong even
/// when bounded. Android's `ApiException.isChainHeadMoved` is the same rule.
final class APIErrorCodeTests: XCTestCase {
    func testChainHeadMovedIsTheOnlyRetryable409() {
        XCTAssertTrue(APIError.isChainHeadMoved(
            status: 409, body: #"{"error":"The hub chain head moved","code":"chain_head_moved","head":null}"#
        ))
        XCTAssertFalse(APIError.isChainHeadMoved(
            status: 409, body: #"{"error":"The hub would have no admin left","code":"chain_last_admin"}"#
        ))
        XCTAssertFalse(APIError.isChainHeadMoved(
            status: 409, body: #"{"error":"Hub is shredded","code":"hub_shredded"}"#
        ))
    }

    func testTheCodeIsReadFromTheCodeFieldNotTheText() {
        // A refusal whose message merely mentions the code is not a lost race.
        XCTAssertFalse(APIError.isChainHeadMoved(
            status: 409, body: #"{"error":"not chain_head_moved","code":"chain_last_admin"}"#
        ))
        XCTAssertFalse(APIError.isChainHeadMoved(status: 409, body: "chain_head_moved"))
        XCTAssertFalse(APIError.isChainHeadMoved(
            status: 400, body: #"{"error":"x","code":"chain_head_moved"}"#
        ))
        XCTAssertNil(APIError.errorCode(body: "not json"))
        XCTAssertEqual(APIError.errorCode(body: #"{"code":"thread_generation_conflict"}"#), "thread_generation_conflict")
    }
}

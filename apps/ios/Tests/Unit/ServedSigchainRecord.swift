import Foundation

/// A user-chain link from the crate's vectors (its `SigchainLink` shape) as the server
/// serves it (`GET /api/users/:pubkey/sigchain`): `seqNo`, `hash`, `payload` as an object.
/// That is the only shape a client is ever served or holds, and the only one
/// `OwnUserChain.linkHash` reads (#3133, #3729); the crate verifies either.
func servedSigchainRecord(_ link: Any) -> Any {
    guard let l = link as? [String: Any] else { return link }
    let payload = (l["payloadJson"] as? String).flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) }
    return [
        "id": l["id"] ?? "", "seqNo": l["seq"] ?? 0, "prevHash": l["prevHash"] ?? NSNull(),
        "hash": l["entryHash"] ?? "", "signerDeviceId": l["signerDeviceId"] ?? "",
        "signerPubkey": l["signerPubkey"] ?? "", "signature": l["signature"] ?? "",
        "timestamp": l["timestamp"] ?? "", "payload": payload ?? NSNull(),
    ] as [String: Any]
}

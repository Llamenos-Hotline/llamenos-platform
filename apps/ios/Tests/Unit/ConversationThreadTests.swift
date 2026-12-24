import Foundation
import Testing
@testable import Llamenos

/// The conversation thread must say what this device can and cannot read, and offer Claim
/// and Reply from permissions the server also enforces (#2202).
@MainActor
@Suite("Conversation thread")
struct ConversationThreadTests {
    private static let device = String(repeating: "ab", count: 32)
    private static let other = String(repeating: "cd", count: 32)

    private func message(id: String = "m1") throws -> ConversationMessage {
        let json: [String: Any] = [
            "id": id, "conversationId": "c1", "direction": "inbound",
            "cryptoFormat": 2, "encryptedContent": "cipher", "readerEnvelopes": [], "headers": [],
            "createdAt": "2026-10-25T10:00:00.000Z",
        ]
        return try JSONDecoder().decode(
            ConversationMessage.self, from: JSONSerialization.data(withJSONObject: json)
        )
    }

    private func conversation(
        channel: String = "sms", status: String = "waiting", assignedTo: String? = nil
    ) throws -> AppConversation {
        var json: [String: Any] = [
            "id": "c1", "channelType": channel, "contactIdentifierHash": "deadbeefdeadbeef",
            "status": status, "createdAt": "2026-10-25T10:00:00.000Z",
        ]
        if let assignedTo { json["assignedTo"] = assignedTo }
        return try JSONDecoder().decode(
            AppConversation.self, from: JSONSerialization.data(withJSONObject: json)
        )
    }

    // MARK: - Unreadable messages stay in the thread

    @Test func aMessageNoSecretOfThisDeviceOpensIsAnExplicitUnreadableRow() throws {
        let row = ThreadMessage(try message(), outcome: .noKeyForThisDevice)
        guard case .unreadable(let unreadable) = row else {
            Issue.record("expected an unreadable row"); return
        }
        #expect(unreadable.reason == .noKeyForThisDevice)
        #expect(unreadable.id == "m1")
    }

    @Test func aSecretThatDoesNotOpenItIsADecryptionFailure() throws {
        let row = ThreadMessage(try message(), outcome: .failed(code: "decryption_failed"))
        guard case .unreadable(let unreadable) = row else {
            Issue.record("expected an unreadable row"); return
        }
        #expect(unreadable.reason == .decryptionFailed)
    }

    @Test func anOpenedMessageIsReadable() throws {
        let row = ThreadMessage(try message(), outcome: .opened("hello"))
        guard case .readable(let readable) = row else {
            Issue.record("expected a readable row"); return
        }
        #expect(readable.text == "hello")
    }

    // MARK: - The thread's readers (#2961, wire §2.7)

    @Test func aWaitingThreadIsReadByItsChannelsRespondersAndAdmins() {
        let readers = ThreadKeysService.threadReaders(channelType: "whatsapp", assignedTo: nil)
        #expect(readers.map(\.kind) == ["purpose", "purpose"])
        #expect(readers.map(\.subject) == ["perm:conversations:claim-whatsapp", "admin"])
    }

    @Test func aWaitingThreadOnAChannelWithNoRespondersGroupIsReadByAdminsAlone() {
        let readers = ThreadKeysService.threadReaders(channelType: "telegram", assignedTo: nil)
        #expect(readers.map(\.kind) == ["purpose"])
        #expect(readers.map(\.subject) == ["admin"])
    }

    @Test func aClaimedThreadIsReadByTheAssigneesUserGroupAndAdmins() {
        let readers = ThreadKeysService.threadReaders(channelType: "sms", assignedTo: Self.device)
        #expect(readers.map(\.kind) == ["user", "purpose"])
        #expect(readers.map(\.subject) == [Self.device, "admin"])
    }

    /// `threadReadersFor` treats an empty assignee as none: the generated rule is that rule.
    @Test func anEmptyAssigneeIsAWaitingThread() {
        let readers = ThreadKeysService.threadReaders(channelType: "sms", assignedTo: "")
        #expect(readers.map(\.subject) == ["perm:conversations:claim-sms", "admin"])
    }

    /// A generation whose signed reader set is `readers`, by default its headers' groups, sorted (#4035).
    private func generation(signed: Bool, headers: [(rid: String, epoch: Int)], readers: [String]? = nil) throws -> ThreadGeneration {
        let signedReaders = readers ?? headers.map { $0.rid }.sorted()
        let json: [String: Any] = [
            "record": [
                "thread": "c1", "gen": 2, "format": 2, "pk": "00",
                "signer": signed ? Self.device as Any : NSNull(), "signerUser": signed ? Self.device as Any : NSNull(),
                "readers": signed ? signedReaders as Any : NSNull(),
                "sig": signed ? String(repeating: "0", count: 128) as Any : NSNull(),
            ],
            "sealed": [
                "tier": 5, "blob": "00",
                "headers": headers.map { ["tier": 5, "hk": 1, "rid": $0.rid, "epoch": $0.epoch, "head": ["seq": 1, "hash": "00"], "enc": "00", "ct": "00"] },
            ],
        ]
        return try JSONDecoder().decode(ThreadGeneration.self, from: JSONSerialization.data(withJSONObject: json))
    }

    private func group(_ id: String, _ kind: String, _ subject: String, epoch: Int) throws -> HubChainGroup {
        let json: [String: Any] = [
            "group": id, "kind": kind, "subject": subject, "epoch": epoch, "format": 2, "pk": "00",
            "reason": "create", "members": [String](),
        ]
        return try JSONDecoder().decode(HubChainGroup.self, from: JSONSerialization.data(withJSONObject: json))
    }

    @Test func aGenerationIsFreshOnlyWhenSignedAndSealedToExactlyTheReadersCurrentEpochs() throws {
        let readers = ThreadKeysService.threadReaders(channelType: "sms", assignedTo: nil)
        let groups = [
            try group("aa", "purpose", "perm:conversations:claim-sms", epoch: 2),
            try group("bb", "purpose", "admin", epoch: 1),
        ]
        #expect(ThreadKeysService.isFresh(try generation(signed: true, headers: [("aa", 2), ("bb", 1)]), readers: readers, groups: groups))
        // Generation 1 is the server's: no client seals to it.
        #expect(!ThreadKeysService.isFresh(try generation(signed: false, headers: [("aa", 2), ("bb", 1)]), readers: readers, groups: groups))
        // The responders rotated since it was minted: a removed member still holds epoch 1.
        #expect(!ThreadKeysService.isFresh(try generation(signed: true, headers: [("aa", 1), ("bb", 1)]), readers: readers, groups: groups))
        // A reader too many, or one missing.
        #expect(!ThreadKeysService.isFresh(try generation(signed: true, headers: [("aa", 2), ("bb", 1), ("cc", 1)]), readers: readers, groups: groups))
        #expect(!ThreadKeysService.isFresh(try generation(signed: true, headers: [("bb", 1)]), readers: readers, groups: groups))
        // The SIGNED reader set is compared with the rule, not the served headers (#4035).
        #expect(!ThreadKeysService.isFresh(try generation(signed: true, headers: [("aa", 2), ("bb", 1)], readers: ["bb"]), readers: readers, groups: groups))
        #expect(!ThreadKeysService.isFresh(try generation(signed: true, headers: [("aa", 2), ("bb", 1)], readers: ["aa", "bb", "cc"]), readers: readers, groups: groups))
    }

    @Test func aGenerationWhoseSignerLeftIsStaleAndTheCrateIsAskedOnlyAboutOneFreshByItsHeaders() throws {
        let readers = ThreadKeysService.threadReaders(channelType: "sms", assignedTo: nil)
        let groups = [
            try group("aa", "purpose", "perm:conversations:claim-sms", epoch: 2),
            try group("bb", "purpose", "admin", epoch: 1),
        ]
        let fresh = try generation(signed: true, headers: [("aa", 2), ("bb", 1)])
        var asked = 0
        #expect(ThreadKeysService.servesReaders(fresh, readers: readers, groups: groups) { _ in asked += 1; return true })
        // The signing device was removed, or the signer's role revoked (#3247).
        #expect(!ThreadKeysService.servesReaders(fresh, readers: readers, groups: groups) { _ in asked += 1; return false })
        // Stale by its headers: the crate is not asked.
        #expect(!ThreadKeysService.servesReaders(try generation(signed: true, headers: [("aa", 1), ("bb", 1)]), readers: readers, groups: groups) { _ in asked += 1; return true })
        #expect(asked == 2)
    }

    // MARK: - Claim

    @Test func claimIsOfferedOnAWaitingConversationToTheChannelClaimPermission() throws {
        let sms = try conversation(channel: "sms")
        #expect(ConversationAccess.canClaim(sms) { $0 == "conversations:claim-sms" })
        #expect(!ConversationAccess.canClaim(sms) { $0 == "conversations:claim-whatsapp" })
    }

    @Test func claimAnyAndWildcardsGrantClaimOnEveryChannel() throws {
        let signal = try conversation(channel: "signal")
        #expect(ConversationAccess.canClaim(signal) { $0 == "conversations:claim-any" })
        // Domain and global wildcards, as `PermissionService` resolves them.
        #expect(ConversationAccess.canClaim(signal) {
            PermissionService.permissionGranted(["conversations:*"], required: $0)
        })
        #expect(ConversationAccess.canClaim(signal) {
            PermissionService.permissionGranted(["*"], required: $0)
        })
    }

    @Test func claimOnTelegramIsOfferedOnlyToAnAdminWhoCanReadIt() throws {
        let telegram = try conversation(channel: "telegram")
        #expect(!ConversationAccess.canClaim(telegram) {
            PermissionService.permissionGranted(["conversations:*"], required: $0)
        })
        #expect(ConversationAccess.canClaim(telegram) {
            PermissionService.permissionGranted(["conversations:claim-any", "settings:manage", "notes:read-all"], required: $0)
        })
    }

    @Test func claimIsNotOfferedWithoutPermissionOrOnAConversationThatIsNotWaiting() throws {
        #expect(!ConversationAccess.canClaim(try conversation()) { _ in false })
        #expect(!ConversationAccess.canClaim(try conversation(status: "active", assignedTo: Self.device)) { _ in true })
        #expect(!ConversationAccess.canClaim(try conversation(status: "closed")) { _ in true })
        #expect(!ConversationAccess.canClaim(try conversation(assignedTo: Self.other)) { _ in true })
    }

    // MARK: - Reply

    @Test func replyIsNotEnabledOnAWaitingConversationBeforeItIsClaimed() throws {
        let waiting = try conversation()
        #expect(!ConversationAccess.canReply(waiting, userPubkey: Self.device) { $0.hasPrefix("conversations:claim") })
    }

    @Test func replyIsEnabledForTheAssigneeAndForSendAny() throws {
        let mine = try conversation(status: "active", assignedTo: Self.device)
        #expect(ConversationAccess.canReply(mine, userPubkey: Self.device) { _ in false })
        let theirs = try conversation(status: "active", assignedTo: Self.other)
        #expect(!ConversationAccess.canReply(theirs, userPubkey: Self.device) { _ in false })
        #expect(ConversationAccess.canReply(theirs, userPubkey: Self.device) { $0 == "conversations:send-any" })
    }
}

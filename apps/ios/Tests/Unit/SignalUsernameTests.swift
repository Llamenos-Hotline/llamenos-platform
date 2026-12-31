import Testing
@testable import Llamenos

/// What account recovery sends as the member's Signal contact (#4281): a username in one
/// spelling, and never a phone number.
struct SignalUsernameTests {
    @Test(arguments: [
        ("maria.42", "maria.42"),
        ("@Maria_K.01", "maria_k.01"),
        ("  _ab.123456789 ", "_ab.123456789"),
    ])
    func aUsernameHasOneSpelling(typed: String, sent: String) {
        #expect(SignalUsername.normalize(typed) == sent)
    }

    @Test(arguments: [
        "", "+15551234567", "15551234567", "+1 (555) 123-4567", "555.1234567",
        "maria", "maria.1", "maria.00", "maria.012", "1maria.42", "ma.42", "@@maria.42",
        "maria@example.org", "maria k.42",
    ])
    func anythingElseIsRefused(typed: String) {
        #expect(SignalUsername.normalize(typed) == nil)
    }
}

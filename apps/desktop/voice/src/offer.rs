//! What this client can answer, judged from the offer alone, before it sends
//! anything (#3181). Pure, so it builds and is tested without liblinphone.

/// Whether liblinphone can answer a DTLS-SRTP offer with its OWN fingerprint,
/// judged from the offer's `a=setup` and `a=fingerprint`.
///
/// liblinphone 5.5's answerer (`OfferAnswerEngine::initiateIncoming`,
/// liblinphone/src/sal/offeranswer.cpp) assigns itself a DTLS role only when
/// the offer is `actpass`, the one role RFC 5763 §5 permits an offerer. Any
/// other offer leaves the role Invalid. The answer then goes out with no
/// `a=setup` and no `a=fingerprint`, and DTLS never starts on either side.
/// That was measured at Tier 2 against a PBX offering `setup:passive` (#3181).
/// It also needs the offerer's fingerprint: without one there is nothing to
/// verify the handshake against.
///
/// So the check runs on the offer, before `linphone_call_accept_with_params`
/// sends a 200 OK. A call that would carry no authenticated keying is never
/// answered, and is not left for `enforce_dtls_deadline` to hang up.
pub fn answerable_dtls_offer(setup: Option<&str>, fingerprint: Option<&str>) -> Result<(), String> {
    let fingerprint = fingerprint.map(str::trim).unwrap_or_default();
    // "<hash-func> <hex pairs>" (RFC 8122 §5); an empty value is no fingerprint.
    let has_fingerprint = fingerprint
        .split_once(' ')
        .is_some_and(|(hash, value)| !hash.is_empty() && !value.trim().is_empty());
    if !has_fingerprint {
        return Err(
            "the offer carries no DTLS fingerprint to verify the handshake against — not answered"
                .into(),
        );
    }
    match setup.map(str::trim) {
        Some(role) if role.eq_ignore_ascii_case("actpass") => Ok(()),
        Some(role) => Err(format!(
            "the offer's DTLS role is setup:{role}, not actpass (RFC 5763 §5) — this client \
             cannot answer it with a fingerprint, so it is not answered"
        )),
        None => Err(
            "the offer names no DTLS role (a=setup) — this client cannot answer it with a \
             fingerprint, so it is not answered"
                .into(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::answerable_dtls_offer;

    const FP: &str = "SHA-256 69:B2:0B:D7:5A:74:9D:9A:51:02:8F:6C:AA:72:35:34:BA:9F:10:B2:75:23:32:29:9C:F2:60:D7:B1:6A:5E:9F";

    #[test]
    fn an_actpass_offer_with_a_fingerprint_is_answered() {
        assert_eq!(answerable_dtls_offer(Some("actpass"), Some(FP)), Ok(()));
    }

    /// The offer #3181 measured: Asterisk with `dtls_setup: passive` offers
    /// `setup:passive`, which liblinphone answers with no fingerprint at all.
    #[test]
    fn a_passive_offer_is_refused_before_any_answer() {
        let why = answerable_dtls_offer(Some("passive"), Some(FP)).unwrap_err();
        assert!(why.contains("setup:passive"), "{why}");
    }

    #[test]
    fn an_active_offer_is_refused() {
        assert!(answerable_dtls_offer(Some("active"), Some(FP)).is_err());
    }

    #[test]
    fn an_offer_with_no_role_is_refused() {
        assert!(answerable_dtls_offer(None, Some(FP)).is_err());
    }

    #[test]
    fn an_offer_with_no_fingerprint_is_refused() {
        for fp in [
            None,
            Some(""),
            Some("SHA-256"),
            Some("SHA-256 "),
            Some("  "),
        ] {
            let why = answerable_dtls_offer(Some("actpass"), fp).unwrap_err();
            assert!(why.contains("no DTLS fingerprint"), "{fp:?}: {why}");
        }
    }
}

//! `llamenos://hub-invite?code=<uuid>[&anchor=<hub>.<seq>.<hash>]` deep links (#1128, #3975).
//!
//! The OS hands a clicked invite link to this process — on Linux and Windows as
//! a command-line argument to a second instance, which `tauri-plugin-single-instance`
//! (built with its `deep-link` feature) forwards here, so `on_open_url` fires on
//! the instance that is already running.
//!
//! Every URL is untrusted input from any program on the machine, so this is an
//! allowlist, not a router: only the invite host is accepted, and only the code
//! and the inviter's hub-chain anchor survive parsing. The code is a bearer
//! token for an invite and nothing more — a link cannot name a server, choose a
//! screen or carry anything else into the webview. The anchor is the hub-chain
//! head the inviter handed over with the code (wire spec §5.7); the webview
//! verifies the hub's chain against it, so dropping it here would quietly turn
//! an anchored invite into trust on first use. A link whose `anchor` is present
//! but malformed, or repeated, is not an invite (§5.7 step 1) and is refused
//! whole. The webview is told that an invite is waiting (a payload-free event)
//! and fetches it with `take_pending_invite`, which hands it over once.
//!
//! The link shape matches what iOS accepts (`InviteCodeParser` in
//! apps/ios/Sources/Services/InviteEnrollmentService.swift): `code=` or
//! `token=`, and at most one `anchor=`.

use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use url::Url;

/// Native → webview event: an invite link arrived; call `take_pending_invite`.
pub const INVITE_EVENT: &str = "invite-deep-link";

const SCHEME: &str = "llamenos";
const INVITE_HOST: &str = "hub-invite";

/// An invite a deep link delivered: the canonical code and, when the link
/// carried one, the inviter's anchor (`<hub>.<seq>.<hash>`, shape-checked).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InviteLink {
    pub code: String,
    pub anchor: Option<String>,
}

/// The most recent invite a deep link delivered, until the webview takes it.
#[derive(Default)]
pub struct PendingInvite(Mutex<Option<InviteLink>>);

impl PendingInvite {
    fn set(&self, invite: InviteLink) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(invite);
    }

    fn take(&self) -> Option<InviteLink> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).take()
    }
}

/// Canonical (lowercase) form of `value` if it is a UUID — the only shape the
/// server issues invite codes in (`crypto.randomUUID()`).
fn canonical_invite_code(value: &str) -> Option<String> {
    let code = value.to_ascii_lowercase();
    let groups: Vec<&str> = code.split('-').collect();
    let lengths = [8usize, 4, 4, 4, 12];
    if groups.len() != lengths.len() {
        return None;
    }
    let well_formed = groups
        .iter()
        .zip(lengths)
        .all(|(group, len)| group.len() == len && group.bytes().all(|b| b.is_ascii_hexdigit()));
    well_formed.then_some(code)
}

/// Whether `value` is shaped `<hub>.<seq>.<hash>` — the anchor the three
/// clients write and read (`ANCHOR` in src/client/lib/invite-code.ts): a hub id
/// of 1–64 lowercase alphanumerics and hyphens not starting with a hyphen, a
/// sequence number of 1–16 digits without a leading zero, and 64 lowercase hex.
fn well_formed_anchor(value: &str) -> bool {
    let parts: Vec<&str> = value.split('.').collect();
    let [hub, seq, hash] = parts.as_slice() else {
        return false;
    };
    let hub_ok = (1..=64).contains(&hub.len())
        && hub
            .bytes()
            .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase() || b == b'-')
        && !hub.starts_with('-');
    let seq_ok = (1..=16).contains(&seq.len())
        && seq.bytes().all(|b| b.is_ascii_digit())
        && !seq.starts_with('0');
    let hash_ok = hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    hub_ok && seq_ok && hash_ok
}

/// The invite in `url`, or `None` if it is not a well-formed invite link. A
/// malformed or repeated `anchor` refuses the link: it is never redeemed as a
/// bare code (§5.7 step 1).
pub fn parse_invite_url(url: &Url) -> Option<InviteLink> {
    if url.scheme() != SCHEME || url.host_str() != Some(INVITE_HOST) || url.port().is_some() {
        return None;
    }
    if !matches!(url.path(), "" | "/") {
        return None;
    }
    let code = url
        .query_pairs()
        .find(|(name, _)| name == "code" || name == "token")
        .and_then(|(_, value)| canonical_invite_code(&value))?;
    let mut anchors = url
        .query_pairs()
        .filter(|(name, _)| name == "anchor")
        .map(|(_, value)| value);
    let anchor = match (anchors.next(), anchors.next()) {
        (None, _) => None,
        (Some(only), None) if well_formed_anchor(&only) => Some(only.into_owned()),
        _ => return None,
    };
    Some(InviteLink { code, anchor })
}

/// Accept the invite links among `urls`, raise the window and tell the webview.
pub fn handle_urls<R: Runtime>(app: &AppHandle<R>, urls: &[Url]) {
    let Some(invite) = urls.iter().find_map(parse_invite_url) else {
        if !urls.is_empty() {
            tauri_plugin_log::log::warn!("ignored a deep link that is not an invite link");
        }
        return;
    };
    app.state::<PendingInvite>().set(invite);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    let _ = app.emit(INVITE_EVENT, ());
}

/// Hand the waiting invite to the webview, once.
#[tauri::command]
pub fn take_pending_invite(state: State<'_, PendingInvite>) -> Option<InviteLink> {
    state.take()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CODE: &str = "3f2b8c1e-9a4d-4e6f-b1c2-7d8e9f0a1b2c";

    fn parse_link(s: &str) -> Option<InviteLink> {
        parse_invite_url(&Url::parse(s).expect("test URL parses"))
    }

    fn parse(s: &str) -> Option<String> {
        parse_link(s).map(|invite| invite.code)
    }

    fn anchor() -> String {
        format!("hub-1.7.{}", "c".repeat(64))
    }

    #[test]
    fn carries_the_inviters_anchor() {
        let a = anchor();
        assert_eq!(
            parse_link(&format!("llamenos://hub-invite?code={CODE}&anchor={a}")),
            Some(InviteLink {
                code: CODE.to_string(),
                anchor: Some(a.clone())
            })
        );
        assert_eq!(
            parse_link(&format!("llamenos://hub-invite?code={CODE}")),
            Some(InviteLink {
                code: CODE.to_string(),
                anchor: None
            })
        );
    }

    #[test]
    fn refuses_a_link_whose_anchor_is_malformed_or_repeated() {
        let a = anchor();
        let c64 = "c".repeat(64);
        for bad in [
            String::new(),
            "hub-1.7".to_string(),
            format!("Hub.7.{c64}"),
            format!("-hub.7.{c64}"),
            format!("hub-1.0.{c64}"),
            format!("hub-1.07.{c64}"),
            format!("hub-1.7.{}", "C".repeat(64)),
            format!("hub-1.7.{}", "c".repeat(63)),
            format!("hub-1.7.{c64}.x"),
            format!("{}.7.{c64}", "h".repeat(65)),
            format!("hub-1.{}.{c64}", "1".repeat(17)),
        ] {
            let url = format!("llamenos://hub-invite?code={CODE}&anchor={bad}");
            assert_eq!(parse_link(&url), None, "{url} must be refused");
        }
        for url in [
            format!("llamenos://hub-invite?code={CODE}&anchor={a}&anchor={a}"),
            format!("llamenos://hub-invite?code={CODE}&anchor={a}&anchor=junk"),
            format!(
                "llamenos://hub-invite?anchor={a}&code={CODE}&anchor=hub-2.9.{}",
                "d".repeat(64)
            ),
        ] {
            assert_eq!(parse_link(&url), None, "{url} must be refused");
        }
    }

    #[test]
    fn accepts_an_invite_link_with_code_or_token() {
        assert_eq!(
            parse(&format!("llamenos://hub-invite?code={CODE}")).as_deref(),
            Some(CODE)
        );
        assert_eq!(
            parse(&format!("llamenos://hub-invite/?token={CODE}")).as_deref(),
            Some(CODE)
        );
    }

    #[test]
    fn canonicalises_an_upper_case_code() {
        let upper = CODE.to_ascii_uppercase();
        assert_eq!(
            parse(&format!("llamenos://hub-invite?code={upper}")).as_deref(),
            Some(CODE)
        );
    }

    #[test]
    fn refuses_anything_that_is_not_an_invite_link() {
        for url in [
            format!("https://hub-invite?code={CODE}"),
            format!("llamenos://oauth/callback?code={CODE}"),
            format!("llamenos://hub-invite/extra?code={CODE}"),
            format!("llamenos://hub-invite:80?code={CODE}"),
            "llamenos://hub-invite?code=not-a-code".to_string(),
            "llamenos://hub-invite?code=".to_string(),
            "llamenos://hub-invite".to_string(),
            format!("llamenos://hub-invite?code={CODE}x"),
            format!("llamenos://hub-invite?code={}", CODE.replace('-', "")),
        ] {
            assert_eq!(parse(&url), None, "{url} must be refused");
        }
    }

    #[test]
    fn the_code_is_handed_over_once() {
        let pending = PendingInvite::default();
        let invite = InviteLink {
            code: CODE.to_string(),
            anchor: Some(anchor()),
        };
        pending.set(invite.clone());
        assert_eq!(pending.take(), Some(invite));
        assert_eq!(pending.take(), None);
    }
}

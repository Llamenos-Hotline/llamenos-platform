//! The one way the app puts text on the system clipboard (#3169).
//!
//! Everything the app lets a user copy is sensitive — a recovery key, a decrypted
//! note, an invite link, a webhook URL — and the system clipboard is not a private
//! place: Windows clipboard history and cloud clipboard, Apple Universal Clipboard
//! and third-party clipboard managers all copy it somewhere else, and any app can
//! read it. So a copy is never a bare `navigator.clipboard.writeText` from the
//! webview. It is [`clipboard_copy_sensitive`], which:
//!
//! * asks the OS **not to sync or record** the clip, with each platform's own
//!   marker (see [`native`]); and
//! * **expires** it: after [`EXPIRY`] the clipboard is cleared, but only if it
//!   still holds the text this module wrote. A clip the user replaced in the
//!   meantime is theirs and is left alone.
//!
//! The text never leaves Rust again once handed over: only a SHA-256 of it is
//! kept, to recognise "still our clip" at expiry.
//!
//! What each platform can promise is reported in [`Protection`], and the UI says
//! it. Linux has no portable marker, so a clip there expires but is not protected
//! from clipboard managers or other X11/Wayland clients, and the toast says so.

use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::Duration;

use serde::Serialize;
use sha2::{Digest, Sha256};
use zeroize::Zeroize;

/// How long a copied clip stays on the clipboard before it is cleared. The UI is
/// told this number (in the copy receipt) and announces it, so it is stated once.
pub const EXPIRY: Duration = Duration::from_secs(60);

/// A decrypted note is the largest thing the app copies. Anything bigger is not
/// something a user selected for copying.
const MAX_COPY_BYTES: usize = 1024 * 1024;

/// What the OS was asked to do with a clip, as far as this platform can.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Protection {
    /// The clip carries this OS's "do not sync / do not record" markers.
    Marked,
    /// This OS has no such marker. The clip still expires.
    None,
}

/// What the webview learns about a copy, so its toast can state it truthfully.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyReceipt {
    pub expires_in_secs: u64,
    pub protection: Protection,
}

/// The OS clipboard, reduced to what the policy needs. [`native::NativeClipboard`]
/// is the real one; tests substitute a recording fake.
pub trait ClipboardBackend: Send + 'static {
    /// Replace the clipboard with `text`, carrying this platform's protection
    /// markers.
    fn write_protected(&mut self, text: &str) -> Result<(), String>;
    /// The text currently on the clipboard, if any.
    fn read_text(&mut self) -> Option<String>;
    fn clear(&mut self) -> Result<(), String>;
    /// What [`write_protected`](Self::write_protected) does on this platform.
    fn protection(&self) -> Protection;
}

fn digest(text: &str) -> [u8; 32] {
    Sha256::digest(text.as_bytes()).into()
}

struct State<B> {
    backend: B,
    /// Bumped by every copy. A timer only acts for the generation that started it,
    /// so a newer copy owns the clipboard and its own, later, expiry.
    generation: u64,
    /// SHA-256 of the clip this module last wrote and has not yet cleared.
    held: Option<[u8; 32]>,
}

/// What an expiry (or an exit-time clear) found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Expiry {
    /// The clipboard still held our clip and was cleared.
    Cleared,
    /// A newer copy replaced this one; that copy's own timer decides.
    Superseded,
    /// The user copied something else meanwhile. Not ours, so not touched.
    NotOurs,
    /// Nothing of ours was on the clipboard.
    Nothing,
    /// The clipboard still held our clip and the OS refused to clear it.
    Failed,
}

pub struct SensitiveClipboard<B: ClipboardBackend> {
    state: Mutex<State<B>>,
    expiry: Duration,
}

impl<B: ClipboardBackend> SensitiveClipboard<B> {
    pub fn new(backend: B, expiry: Duration) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(State {
                backend,
                generation: 0,
                held: None,
            }),
            expiry,
        })
    }

    fn lock(&self) -> MutexGuard<'_, State<B>> {
        // A panic while holding the lock must not turn into a clipboard that can
        // never be cleared again.
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Put `text` on the clipboard, protected, and schedule its expiry.
    pub fn copy(self: &Arc<Self>, text: &str) -> Result<CopyReceipt, String> {
        if text.len() > MAX_COPY_BYTES {
            return Err("refusing to copy: the text is too large".to_string());
        }
        let (generation, protection) = {
            let mut state = self.lock();
            state.backend.write_protected(text)?;
            state.generation += 1;
            state.held = Some(digest(text));
            (state.generation, state.backend.protection())
        };
        let this = Arc::clone(self);
        let expiry = self.expiry;
        thread::spawn(move || {
            thread::sleep(expiry);
            this.expire(generation);
        });
        Ok(CopyReceipt {
            expires_in_secs: self.expiry.as_secs(),
            protection,
        })
    }

    /// Clear the clipboard if `generation` is still the latest copy and the
    /// clipboard still holds it.
    pub fn expire(&self, generation: u64) -> Expiry {
        let mut state = self.lock();
        if state.generation != generation {
            return Expiry::Superseded;
        }
        Self::clear_if_ours(&mut state)
    }

    /// Clear our clip now, if it is still on the clipboard — the app is closing
    /// and its timer will not get to run.
    pub fn clear_now(&self) -> Expiry {
        let mut state = self.lock();
        Self::clear_if_ours(&mut state)
    }

    fn clear_if_ours(state: &mut State<B>) -> Expiry {
        let Some(held) = state.held else {
            return Expiry::Nothing;
        };
        let still_ours = state
            .backend
            .read_text()
            .is_some_and(|current| digest(&current) == held);
        // Whatever the answer, this clip is no longer ours to track.
        state.held = None;
        if !still_ours {
            return Expiry::NotOurs;
        }
        match state.backend.clear() {
            Ok(()) => Expiry::Cleared,
            // A clipboard that will not clear is not something to hide: it is the
            // one failure that leaves a secret behind.
            Err(e) => {
                tauri_plugin_log::log::error!("could not clear the expired clipboard: {e}");
                Expiry::Failed
            }
        }
    }
}

/// Managed Tauri state.
pub struct ClipboardState(pub Arc<SensitiveClipboard<native::NativeClipboard>>);

impl ClipboardState {
    pub fn new() -> Self {
        Self(SensitiveClipboard::new(
            native::NativeClipboard::new(),
            EXPIRY,
        ))
    }
}

impl Default for ClipboardState {
    fn default() -> Self {
        Self::new()
    }
}

/// Copy text to the system clipboard as a sensitive, expiring clip. The only
/// command through which the webview may write the clipboard.
#[tauri::command]
pub fn clipboard_copy_sensitive(
    state: tauri::State<'_, ClipboardState>,
    mut text: String,
) -> Result<CopyReceipt, String> {
    let receipt = state.0.copy(&text);
    text.zeroize();
    receipt
}

pub mod native {
    //! The real clipboards, one per platform.
    //!
    //! * **Windows** (arboard): `ExcludeClipboardContentFromMonitorProcessing`,
    //!   `CanIncludeInClipboardHistory = 0`, `CanUploadToCloudClipboard = 0` —
    //!   <https://learn.microsoft.com/windows/win32/dataxchg/clipboard-formats>.
    //! * **macOS** (NSPasteboard directly, because arboard clears the board before
    //!   writing and so cannot make a write host-only): the contents are prepared
    //!   with `NSPasteboardContentsCurrentHostOnly` — no Universal Clipboard — and
    //!   the `org.nspasteboard.ConcealedType` marker clipboard managers honour.
    //! * **Linux** (arboard): no portable marker. The KDE password-manager hint is
    //!   set, which Klipper honours, but nothing stops another X11/Wayland client
    //!   reading the clip, so [`Protection::None`] is reported.

    use super::{ClipboardBackend, Protection};

    #[cfg(not(target_os = "macos"))]
    pub struct NativeClipboard {
        /// Kept for the life of the process: on X11 the clip is served by the
        /// process that owns it, and would vanish with the handle.
        inner: Option<arboard::Clipboard>,
    }

    #[cfg(not(target_os = "macos"))]
    impl NativeClipboard {
        pub fn new() -> Self {
            Self { inner: None }
        }

        fn board(&mut self) -> Result<&mut arboard::Clipboard, String> {
            if self.inner.is_none() {
                self.inner = Some(
                    arboard::Clipboard::new().map_err(|e| format!("clipboard unavailable: {e}"))?,
                );
            }
            Ok(self.inner.as_mut().expect("just initialised"))
        }
    }

    #[cfg(not(target_os = "macos"))]
    impl ClipboardBackend for NativeClipboard {
        fn write_protected(&mut self, text: &str) -> Result<(), String> {
            let board = self.board()?;
            let set = board.set();
            #[cfg(windows)]
            let set = {
                use arboard::SetExtWindows;
                set.exclude_from_monitoring()
                    .exclude_from_cloud()
                    .exclude_from_history()
            };
            #[cfg(all(unix, not(target_os = "macos")))]
            let set = {
                use arboard::SetExtLinux;
                set.exclude_from_history()
            };
            set.text(text.to_owned())
                .map_err(|e| format!("could not copy: {e}"))
        }

        fn read_text(&mut self) -> Option<String> {
            self.board().ok()?.get_text().ok()
        }

        fn clear(&mut self) -> Result<(), String> {
            self.board()?
                .clear()
                .map_err(|e| format!("could not clear the clipboard: {e}"))
        }

        fn protection(&self) -> Protection {
            if cfg!(windows) {
                Protection::Marked
            } else {
                Protection::None
            }
        }
    }

    #[cfg(target_os = "macos")]
    pub struct NativeClipboard;

    #[cfg(target_os = "macos")]
    impl NativeClipboard {
        pub fn new() -> Self {
            Self
        }
    }

    #[cfg(target_os = "macos")]
    impl ClipboardBackend for NativeClipboard {
        fn write_protected(&mut self, text: &str) -> Result<(), String> {
            use objc2_app_kit::{
                NSPasteboard, NSPasteboardContentsOptions, NSPasteboardTypeString,
            };
            use objc2_foundation::{NSString, ns_string};

            let board = NSPasteboard::generalPasteboard();
            // Declares the new contents and makes them host-only: not offered to
            // Universal Clipboard. Must come before anything is written.
            board.prepareForNewContentsWithOptions(NSPasteboardContentsOptions::CurrentHostOnly);
            // SAFETY: `NSPasteboardTypeString` is a constant AppKit initialises.
            let string_type = unsafe { NSPasteboardTypeString };
            let wrote = board.setString_forType(&NSString::from_str(text), string_type);
            if !wrote {
                return Err("could not copy: the pasteboard refused the text".to_string());
            }
            // nspasteboard.org's marker for clipboard managers (not an Apple API).
            board.setString_forType(
                ns_string!(""),
                &NSString::from_str("org.nspasteboard.ConcealedType"),
            );
            Ok(())
        }

        fn read_text(&mut self) -> Option<String> {
            use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
            let board = NSPasteboard::generalPasteboard();
            // SAFETY: as above.
            let string_type = unsafe { NSPasteboardTypeString };
            board.stringForType(string_type).map(|s| s.to_string())
        }

        fn clear(&mut self) -> Result<(), String> {
            use objc2_app_kit::NSPasteboard;
            NSPasteboard::generalPasteboard().clearContents();
            Ok(())
        }

        fn protection(&self) -> Protection {
            Protection::Marked
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{self, Receiver, Sender};

    /// A clipboard that records what the policy does to it. `cleared` is signalled
    /// on every clear, so a test can wait for the timer instead of sleeping.
    struct Fake {
        content: Arc<Mutex<Option<String>>>,
        cleared: Sender<()>,
        fail_clear: bool,
    }

    impl ClipboardBackend for Fake {
        fn write_protected(&mut self, text: &str) -> Result<(), String> {
            *self.content.lock().unwrap() = Some(text.to_string());
            Ok(())
        }
        fn read_text(&mut self) -> Option<String> {
            self.content.lock().unwrap().clone()
        }
        fn clear(&mut self) -> Result<(), String> {
            if self.fail_clear {
                return Err("denied".to_string());
            }
            *self.content.lock().unwrap() = None;
            let _ = self.cleared.send(());
            Ok(())
        }
        fn protection(&self) -> Protection {
            Protection::Marked
        }
    }

    type Board = Arc<Mutex<Option<String>>>;

    fn fixture(expiry: Duration) -> (Arc<SensitiveClipboard<Fake>>, Board, Receiver<()>) {
        let content: Board = Arc::default();
        let (cleared, rx) = mpsc::channel();
        let clip = SensitiveClipboard::new(
            Fake {
                content: Arc::clone(&content),
                cleared,
                fail_clear: false,
            },
            expiry,
        );
        (clip, content, rx)
    }

    const KEY: &str = "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567";

    #[test]
    fn the_text_lands_on_the_clipboard_intact() {
        let (clip, board, _rx) = fixture(Duration::from_secs(3600));
        clip.copy(KEY).unwrap();
        assert_eq!(board.lock().unwrap().as_deref(), Some(KEY));
    }

    #[test]
    fn the_receipt_states_the_expiry_and_the_protection() {
        let (clip, _board, _rx) = fixture(Duration::from_secs(60));
        let receipt = clip.copy(KEY).unwrap();
        assert_eq!(
            receipt,
            CopyReceipt {
                expires_in_secs: 60,
                protection: Protection::Marked
            }
        );
    }

    #[test]
    fn the_clip_is_cleared_when_the_timer_fires() {
        let (clip, board, cleared) = fixture(Duration::from_millis(30));
        clip.copy(KEY).unwrap();
        // Event-based: the timer thread signals the clear; nothing here sleeps.
        cleared
            .recv_timeout(Duration::from_secs(10))
            .expect("the expiry timer never cleared the clip");
        assert_eq!(*board.lock().unwrap(), None);
    }

    #[test]
    fn expiry_clears_a_clip_that_is_still_ours() {
        let (clip, board, _rx) = fixture(Duration::from_secs(3600));
        clip.copy(KEY).unwrap();
        assert_eq!(clip.expire(1), Expiry::Cleared);
        assert_eq!(*board.lock().unwrap(), None);
    }

    #[test]
    fn expiry_leaves_a_clip_the_user_replaced() {
        let (clip, board, _rx) = fixture(Duration::from_secs(3600));
        clip.copy(KEY).unwrap();
        *board.lock().unwrap() = Some("something the user copied".to_string());
        assert_eq!(clip.expire(1), Expiry::NotOurs);
        assert_eq!(
            board.lock().unwrap().as_deref(),
            Some("something the user copied")
        );
    }

    #[test]
    fn an_older_timer_does_not_clear_a_newer_copy() {
        let (clip, board, _rx) = fixture(Duration::from_secs(3600));
        clip.copy("first").unwrap();
        clip.copy("second").unwrap();
        assert_eq!(clip.expire(1), Expiry::Superseded);
        assert_eq!(board.lock().unwrap().as_deref(), Some("second"));
        assert_eq!(clip.expire(2), Expiry::Cleared);
    }

    #[test]
    fn closing_the_app_clears_our_clip_but_not_the_users() {
        let (clip, board, _rx) = fixture(Duration::from_secs(3600));
        clip.copy(KEY).unwrap();
        assert_eq!(clip.clear_now(), Expiry::Cleared);
        assert_eq!(*board.lock().unwrap(), None);
        assert_eq!(clip.clear_now(), Expiry::Nothing);

        clip.copy(KEY).unwrap();
        *board.lock().unwrap() = Some("theirs".to_string());
        assert_eq!(clip.clear_now(), Expiry::NotOurs);
        assert_eq!(board.lock().unwrap().as_deref(), Some("theirs"));
    }

    #[test]
    fn a_clip_that_will_not_clear_is_not_reported_as_cleared() {
        let content: Board = Arc::default();
        let (cleared, _rx) = mpsc::channel();
        let clip = SensitiveClipboard::new(
            Fake {
                content,
                cleared,
                fail_clear: true,
            },
            Duration::from_secs(3600),
        );
        clip.copy(KEY).unwrap();
        assert_eq!(clip.expire(1), Expiry::Failed);
    }

    #[test]
    fn an_oversized_text_is_refused_and_nothing_is_written() {
        let (clip, board, _rx) = fixture(Duration::from_secs(3600));
        assert!(clip.copy(&"a".repeat(MAX_COPY_BYTES + 1)).is_err());
        assert_eq!(*board.lock().unwrap(), None);
    }

    #[test]
    fn the_production_expiry_is_sixty_seconds() {
        assert_eq!(EXPIRY, Duration::from_secs(60));
    }
}

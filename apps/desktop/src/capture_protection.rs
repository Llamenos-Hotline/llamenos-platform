//! Screen-capture protection (#3167).
//!
//! Decrypted content must not be capturable on any client — not by screenshot,
//! screen recording, mirroring or screen sharing. On desktop that is the OS
//! window "content protection" flag (`SetWindowDisplayAffinity` on Windows,
//! `NSWindow.sharingType` on macOS), applied to **every** window for the whole
//! life of the process. It is not per screen and there is no setting to turn it
//! off.
//!
//! Linux is the exception: tao documents `content_protected` as unsupported
//! there (X11 and Wayland expose no window-level capture-exclusion primitive),
//! so nothing blocks capture. Rather than imply otherwise, the webview shows a
//! persistent, dismiss-proof notice (`CapturePolicyNotice`); the threat model
//! records the gap (`docs/security/SCREEN_CAPTURE.md`).
//!
//! Two layers keep a new window from slipping through:
//!   * `tauri.conf.json` sets `contentProtected: true` on every declared window,
//!     and [`protect_all_windows`] re-asserts it at startup;
//!   * the tests below fail if a declared window lacks the flag or if any source
//!     file builds a window with `WebviewWindowBuilder`/`WindowBuilder` without
//!     calling `content_protected(true)`.

use serde::Serialize;
use tauri::{Manager, Runtime};

/// What the platform can actually guarantee about screen capture.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureProtectionStatus {
    /// `true` when the OS excludes this app's windows from capture. `false` on
    /// Linux, where the flag is a no-op and the webview must say so.
    pub enforced: bool,
}

/// Whether the target platform honours window content protection.
pub const fn platform_enforces_content_protection() -> bool {
    !cfg!(target_os = "linux")
}

/// Report to the webview whether capture protection is enforced here.
#[tauri::command]
pub fn capture_protection_status() -> CaptureProtectionStatus {
    CaptureProtectionStatus {
        enforced: platform_enforces_content_protection(),
    }
}

/// Re-assert content protection on every window that exists at startup. The
/// config already declares it; this is the runtime half of the guard so a
/// config regression cannot silently leave a window capturable.
pub fn protect_all_windows<R: Runtime, M: Manager<R>>(manager: &M) -> tauri::Result<()> {
    for window in manager.webview_windows().values() {
        window.set_content_protected(true)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    fn crate_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
    }

    #[test]
    fn every_configured_window_is_content_protected() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json");
        let windows = conf["app"]["windows"].as_array().expect("app.windows");
        assert!(!windows.is_empty(), "no windows configured");
        for w in windows {
            assert_eq!(
                w["contentProtected"],
                serde_json::Value::Bool(true),
                "window {:?} must set contentProtected: true",
                w["label"].as_str().unwrap_or("main")
            );
        }
    }

    fn rust_sources(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).expect("read_dir") {
            let path = entry.expect("entry").path();
            if path.is_dir() {
                rust_sources(&path, out);
            } else if path.extension().is_some_and(|e| e == "rs") {
                out.push(path);
            }
        }
    }

    #[test]
    fn no_window_is_built_without_content_protection() {
        let mut files = Vec::new();
        rust_sources(&crate_dir().join("src"), &mut files);
        assert!(!files.is_empty());
        for file in files {
            if file
                .file_name()
                .is_some_and(|n| n == "capture_protection.rs")
            {
                continue;
            }
            let src = std::fs::read_to_string(&file).expect("read source");
            let builds_window = src.contains("WebviewWindowBuilder")
                || src.contains("WindowBuilder")
                || src.contains("WebviewWindow::builder");
            if builds_window {
                assert!(
                    src.contains("content_protected(true)"),
                    "{} builds a window without content_protected(true)",
                    file.display()
                );
            }
        }
    }

    #[test]
    fn linux_reports_protection_as_not_enforced() {
        assert_eq!(
            capture_protection_status().enforced,
            !cfg!(target_os = "linux")
        );
    }
}

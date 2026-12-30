mod api_config;
mod backup_file;
mod capture_protection;
mod cert_pin;
mod clipboard;
mod crypto;
mod deep_link;
mod net;
mod process_hardening;
mod vault;
mod voice;

use tauri::{Emitter, Manager};

use crate::clipboard::ClipboardState;
use crate::crypto::CryptoState;
use crate::net::{PinnedNet, ProbeLimiter, WsRegistry};

/// The expiry timer dies with the process, so a clip copied just before quitting
/// would otherwise outlive the app on Windows and macOS (#3169).
pub(crate) fn clear_clipboard_on_exit(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<ClipboardState>() {
        state.0.clear_now();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // First, before any secret is in memory. A development build keeps its dumps
    // for debugging; a shipped build never writes one.
    if !cfg!(debug_assertions)
        && let Err(e) = process_hardening::forbid_core_dumps()
    {
        eprintln!("could not suppress crash dumps: {e}");
    }
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_notification::init())
        // Registered before deep-link: with its `deep-link` feature it forwards
        // a second instance's `llamenos://` argument to this one (#1128).
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // Focus existing window when second instance launched
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
                // Visual feedback: unminimize if minimized
                let _ = window.unminimize();
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_log::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Native dialogs — used only from Rust (`api_config::api_config_request_clear`
        // #788, `backup_file::save_backup_file` #2111), never exposed to the
        // webview as their own IPC commands.
        .plugin(tauri_plugin_dialog::init());

    // Updater disabled for Flatpak builds (Flatpak has its own update mechanism)
    #[cfg(feature = "updater")]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

    builder
        // Register CryptoState as managed state (v3: Ed25519 + X25519 device keys)
        .manage(CryptoState::new())
        // Sensitive, expiring clipboard writes (#3169) — the webview never writes
        // the clipboard itself.
        .manage(ClipboardState::new())
        // Registry of live Rust-proxied WebSocket connections (#739)
        .manage(WsRegistry::default())
        // One-per-second budget for first-run health probes (#739)
        .manage(ProbeLimiter::default())
        // Pinned HTTP client + WebSocket TLS connector for the configured
        // backend (#775) — populated below, once a backend is configured.
        .manage(PinnedNet::default())
        // One-time confirmation token for api_config_clear (#788)
        .manage(api_config::ClearConfirmState::default())
        // Set for the rest of the process by the panic wipe; while set,
        // api_config_set needs the native confirmation token too (#3558)
        .manage(api_config::WipedState::default())
        // Invite code delivered by a `llamenos://hub-invite` link (#1128)
        .manage(deep_link::PendingInvite::default())
        // In-app audio (#1770): lifecycle policy + the liblinphone core
        .manage(voice::VoiceState::default())
        .setup(|app| {
            // The device-key vault (#3207): the Argon2id envelope and the unlock
            // lockout, as owner-only files in the app data directory. Without
            // that directory there is nowhere to keep them.
            app.manage(vault::Vault::new(app.path().app_data_dir()?));

            // Rehydrate the pinned TLS client/connector from whatever backend
            // was already configured on a previous run (#775). Must happen
            // before the webview can call `net_fetch`/`net_ws_connect`.
            if let Err(e) = net::load_or_reset_pinned_net(app.handle()) {
                tauri_plugin_log::log::warn!("could not load pinned backend config: {e}");
            }

            // Invite deep links (#1128). Linux has no install-time scheme
            // registration for every bundle format (AppImage), so register at
            // runtime; Windows only needs it for unbundled dev builds.
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                #[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
                if let Err(e) = app.deep_link().register_all() {
                    tauri_plugin_log::log::warn!("could not register the llamenos:// scheme: {e}");
                }
                // Cold start: the app was launched by the link itself.
                if let Ok(Some(urls)) = app.deep_link().get_current() {
                    deep_link::handle_urls(app.handle(), &urls);
                }
                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    deep_link::handle_urls(&handle, &event.urls());
                });
            }

            // Decrypted content must not be capturable (#3167): every window,
            // for the whole process lifetime, no setting to turn it off.
            capture_protection::protect_all_windows(app)?;

            // System tray setup
            use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
            use tauri::tray::TrayIconBuilder;

            let show_hide = MenuItem::with_id(app, "show_hide", "Show / Hide", true, None::<&str>)?;
            #[cfg(feature = "updater")]
            let check_updates = MenuItem::with_id(
                app,
                "check_updates",
                "Check for Updates\u{2026}",
                true,
                None::<&str>,
            )?;
            let about = MenuItem::with_id(
                app,
                "about",
                format!("About Hotline v{}", env!("CARGO_PKG_VERSION")),
                true,
                None::<&str>,
            )?;
            let separator = PredefinedMenuItem::separator(app)?;
            let quit = MenuItem::with_id(app, "quit", "Quit Hotline", true, None::<&str>)?;

            #[cfg(feature = "updater")]
            let menu = Menu::with_items(
                app,
                &[
                    &show_hide,
                    &separator,
                    &check_updates,
                    &about,
                    &separator,
                    &quit,
                ],
            )?;
            #[cfg(not(feature = "updater"))]
            let menu = Menu::with_items(app, &[&show_hide, &separator, &about, &separator, &quit])?;

            TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Hotline")
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "show_hide" => {
                        if let Some(window) = app.get_webview_window("main") {
                            if window.is_visible().unwrap_or(false) {
                                let _ = window.hide();
                            } else {
                                let _ = window.show();
                                let _ = window.set_focus();
                                let _ = window.unminimize();
                            }
                        }
                    }
                    #[cfg(feature = "updater")]
                    "check_updates" => {
                        // Emit event to frontend so the UI can show update progress
                        let _ = app.emit("check-for-updates", ());
                    }
                    "about" => {
                        // Show the main window with focus (about info shown in-app)
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                            let _ = app.emit("navigate", "/settings");
                        }
                    }
                    "quit" => {
                        // Unregister in-app audio (best-effort: nothing on disk
                        // depends on it), then zeroize crypto state before exit
                        voice::shutdown(app);
                        if let Some(state) = app.try_state::<CryptoState>() {
                            state.lock();
                        }
                        clear_clipboard_on_exit(app);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let tauri::tray::TrayIconEvent::DoubleClick { .. } = event {
                        if let Some(window) = tray.app_handle().get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                            let _ = window.unminimize();
                        }
                    }
                })
                .build(app)?;

            // Lock crypto state when window is destroyed (app closing)
            let app_handle = app.handle().clone();
            if let Some(window) = app.get_webview_window("main") {
                window.on_window_event(move |event| {
                    if let tauri::WindowEvent::Destroyed = event {
                        voice::shutdown(&app_handle);
                        if let Some(state) = app_handle.try_state::<CryptoState>() {
                            state.lock();
                        }
                        clear_clipboard_on_exit(&app_handle);
                    }
                });
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // Screen-capture protection status (#3167)
            capture_protection::capture_protection_status,
            // Device key management (secrets stay in Rust)
            crypto::device_generate_and_load,
            crypto::device_generate_ephemeral,
            crypto::unlock_with_pin,
            // The device-key vault: an owner-only file, written atomically (#3207)
            vault::has_device_keys,
            vault::secure_store_get,
            vault::secure_store_set,
            vault::secure_store_delete,
            crypto::lock_crypto,
            crypto::is_crypto_unlocked,
            crypto::get_device_pubkeys,
            // Auth (Ed25519)
            crypto::create_auth_token_from_state,
            crypto::create_nonceless_auth_token_from_state,
            // Ed25519 signing (purpose-bound only) / verification
            crypto::sign_ws_challenge_from_state,
            crypto::ed25519_verify,
            // HPKE envelope encryption
            crypto::shape_seal,
            crypto::shape_open_from_state,
            crypto::shape_content_aad,
            crypto::seal_case_from_state,
            crypto::open_case_from_state,
            crypto::seal_ban_reason_from_state,
            crypto::open_ban_reason_from_state,
            // PUK (Per-User Key — seed stays in Rust CryptoState)
            crypto::puk_create_from_state,
            crypto::puk_rotate_from_state,
            crypto::puk_unwrap_seed_from_state,
            crypto::puk_owed_envelope_from_state,
            crypto::puk_check_envelope_from_state,
            // Sigchain
            crypto::sigchain_create_link_from_state,
            crypto::sigchain_verify,
            crypto::sigchain_verify_users,
            crypto::hub_chain_call,
            crypto::hub_chain_sign_from_state,
            crypto::v2_call,
            crypto::v2_seal_tier,
            crypto::v2_open_tier,
            crypto::file_upload_begin,
            crypto::file_upload_next,
            crypto::file_upload_seal_next,
            crypto::file_upload_finish,
            crypto::file_download_begin,
            crypto::file_download_open_next,
            crypto::file_download_open_at,
            crypto::file_download_finish,
            crypto::file_verify_begin,
            crypto::file_verify_feed,
            crypto::file_verify_finish,
            crypto::file_session_close,
            crypto::recovery_approval_sign_from_state,
            crypto::hub_invite_sign_from_state,
            crypto::user_init_payload_from_state,
            crypto::sigchain_verify_link,
            // SFrame key derivation
            crypto::sframe_derive_key,
            // Hub key management (key stays in Rust CryptoState)
            crypto::set_server_event_keys,
            crypto::open_server_event,
            // Device-local sealing (drafts, offline queue) — key derived from the device seed
            crypto::seal_device_local_from_state,
            crypto::open_device_local_from_state,
            // SAS emoji verification
            crypto::derive_sas,
            // Member key fingerprint an admin compares before approving (#3971)
            crypto::member_key_fingerprint,
            // Shamir secret sharing (only stateless verification — split/combine are internal)
            crypto::shamir_commit,
            crypto::shamir_verify,
            // Ban digest (#2759): blind/finalize a typed number; the server never sees it
            crypto::ban_digest_blind,
            crypto::ban_digest_finalize,
            // H16: Recovery group key isolation (combine+decrypt in Rust only)
            crypto::recovery_group_create,
            crypto::recovery_share_contribute_from_state,
            crypto::recovery_share_liveness_proof_from_state,
            crypto::recovery_group_reconstruct_from_shares,
            crypto::recovery_group_load_puk_seed,
            // C06: Missing IPC commands
            crypto::device_import_and_load,
            crypto::generate_backup_from_state,
            crypto::generate_recovery_key,
            crypto::backup_verify_credential,
            crypto::restore_backup_and_load,
            // H17: delete the device-key vault
            crypto::wipe_keys,
            crypto::wipe_device,
            // Device provisioning (seed NEVER enters the webview)
            crypto::provision_create_session,
            crypto::provision_compute_sas,
            crypto::provision_decrypt_and_import,
            // Sensitive, expiring clipboard write (#3169)
            clipboard::clipboard_copy_sensitive,
            // Encrypted backup -> disk behind a native save dialog (#2111)
            backup_file::save_backup_file,
            // Configured backend address (#738) — persisted and validated in Rust;
            // the webview holds no store-plugin permission for it.
            api_config::api_config_get,
            api_config::api_config_set,
            api_config::api_config_request_clear,
            api_config::api_config_clear,
            // Runtime-enforced network egress (#739) — the webview's CSP connect-src
            // allows only `ipc:`; all HTTP/WS traffic to the configured backend goes
            // through these commands instead of a browser fetch/WebSocket.
            net::net_fetch,
            net::net_probe_health,
            net::net_ws_connect,
            net::net_ws_send,
            net::net_ws_close,
            // Invite deep link (#1128) — the code, handed over once
            deep_link::take_pending_invite,
            // Voice (SIP/WebRTC — credential confined to the shell, #1770)
            voice::voice_sync_registrations,
            voice::voice_unregister_all,
            voice::voice_answer,
            voice::voice_decline,
            voice::voice_hangup,
            voice::voice_set_muted,
            voice::voice_list_audio_devices,
            voice::voice_select_audio_device,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

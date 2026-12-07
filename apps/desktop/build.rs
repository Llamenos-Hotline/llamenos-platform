fn main() {
    voice_runtime_rpath();
    tauri_build::build()
}

/// With the `voice` feature the binary links liblinphone (#1770), and an installed
/// Linux app finds the SDK's shared libraries through this RUNPATH, relative to
/// the binary (`$ORIGIN`), without the user installing anything:
///
///   - `$ORIGIN/../lib/<productName>/linphone-sdk/lib`: where the deb and rpm
///     install them (`/usr/bin/<binary>` → `/usr/lib/<productName>/…`, the app's
///     private directory, so they can never collide with a distro liblinphone);
///   - `$ORIGIN/../lib`: the AppImage's `usr/lib`, where its bundle puts them.
///     linuxdeploy resolves the binary's libraries through this entry while it
///     builds the AppImage, then rewrites the RUNPATH to just this.
///
/// The SDK's own libraries carry `RUNPATH=$ORIGIN`, so the rest of the closure
/// resolves from the same directory. `tauri.voice.linux-x86_64.conf.json` puts
/// the libraries there; `scripts/release/check-desktop-voice-artifact.ts` proves,
/// in each built installer, that the loader resolves them to the bundled copy.
fn voice_runtime_rpath() {
    println!("cargo:rerun-if-changed=tauri.conf.json");
    if std::env::var_os("CARGO_FEATURE_VOICE").is_none()
        || std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("linux")
    {
        return;
    }
    let conf = std::fs::read_to_string("tauri.conf.json").expect("read tauri.conf.json");
    let conf: serde_json::Value = serde_json::from_str(&conf).expect("parse tauri.conf.json");
    let product = conf["productName"]
        .as_str()
        .expect("tauri.conf.json has a productName");
    // Bins only: the lib target is also a cdylib, and nothing loads it from /usr/bin.
    println!(
        "cargo:rustc-link-arg-bins=-Wl,-rpath,$ORIGIN/../lib/{product}/linphone-sdk/lib:$ORIGIN/../lib"
    );
}

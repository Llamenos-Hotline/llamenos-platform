//! The PUK seed never crosses a host boundary (#4041).
//!
//! The crate creates, opens and rotates the PUK seed inside a Rust session —
//! the mobile session (`ffi_v3.rs`) or the desktop shell's `CryptoState`
//! (`apps/desktop/src/crypto.rs`) — and hands the host only what it stores or
//! posts: the envelopes and the public PUK state. Before #4041,
//! `mobile_puk_create` returned `seedHex` to Swift and Kotlin, `mobile_puk_rotate`
//! took `old_seed_hex` back, `mobile_puk_unwrap_seed` returned the seed and
//! `mobile_puk_derive_state` took one.
//!
//! This gate reads every host-facing PUK entry point — the UniFFI exports, the
//! server's C ABI, the desktop's Tauri commands and the tracked Kotlin and
//! Swift bindings Gradle and Xcode compile — and fails if any of them takes a
//! seed, names one in its answer, or answers with a bare string or bytes
//! (which is how a seed went out). It also reads every exported function in
//! those files that opens an envelope by shape, whatever its name: a
//! caller-chosen shape must be refused when it is a seed shape, and a
//! function that opens a seed itself may not answer it. The one PUK export that answers with a
//! string, `mobile_puk_create`, answers JSON, and `ffi_v3.rs`'s
//! `puk_create_and_rotate` pins its keys to exactly `{deviceId, envelope,
//! pukState}`. The public records the bindings return are checked field by
//! field.
//!
//! The walk reads files, not `git ls-files`: `fleet/verify` runs the suites in
//! a `.git`-less export.
//!
//! This is a module of `envelope_aad_cross_platform`, not a test target of its
//! own: it reads host sources outside the crate (the desktop shell, the Kotlin
//! and Swift bindings), and that target is the one that runs when the crate is
//! unchanged (`CRYPTO_CRATE=false` in ci.yml), so a change to a host file still
//! reaches this guard. It reads the repo through the parent's `read`, so the
//! repo-root lookup stays in that one file, which `ci-tooling-inputs.test.ts`
//! requires.

use super::read;

/// A word that names a seed: `seed`, `seedHex`, `old_seed_hex`, `oldSeedHex`…
fn names_a_seed(text: &str) -> bool {
    text.to_ascii_lowercase().contains("seed")
}

/// Host-facing PUK functions that answer a string, each with the reason the
/// string is not a seed. Anything else answering a string or bytes fails.
const JSON_ANSWERS: &[(&str, &str)] = &[(
    "mobile_puk_create",
    "answers JSON {pukState, envelope, deviceId}; ffi_v3.rs puk_create_and_rotate pins the keys",
)];

/// One exported Rust function: its name, its signature text (parameters and
/// return type) and its body.
struct RustFn {
    name: String,
    signature: String,
    body: String,
}

/// Every function in `src` that directly follows `marker` (an attribute such
/// as `#[uniffi::export]`), or is declared `extern "C"` when `marker` is that.
fn exported_fns(src: &str, marker: &str) -> Vec<RustFn> {
    let mut out = Vec::new();
    let mut rest = src;
    while let Some(at) = rest.find(marker) {
        let after = &rest[at + marker.len()..];
        let Some(fn_at) = after.find("fn ") else {
            break;
        };
        // The marker belongs to this fn only if nothing but attributes,
        // doc comments and `pub` / `extern "C"` sit between them.
        let gap = &after[..fn_at];
        let belongs = gap.lines().all(|l| {
            let t = l.trim();
            t.is_empty()
                || t.starts_with("#[")
                || t.starts_with("///")
                || t.starts_with("//")
                || t == "pub"
                || t == "pub extern \"C\""
                || t == "extern \"C\""
                || t.starts_with("pub ")
        });
        let decl = &after[fn_at + 3..];
        let name: String = decl
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
            .collect();
        let open = decl.find('{').expect("fn without a body");
        let signature = decl[name.len()..open].to_string();
        let mut depth = 0usize;
        let mut end = open;
        for (i, c) in decl[open..].char_indices() {
            match c {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        end = open + i;
                        break;
                    }
                }
                _ => {}
            }
        }
        if belongs {
            out.push(RustFn {
                name,
                signature,
                body: decl[open..=end].to_string(),
            });
        }
        rest = &decl[open..];
    }
    out
}

fn is_puk(name: &str) -> bool {
    name.to_ascii_lowercase().contains("puk")
}

/// The return type text of a Rust signature, or `""` for `()`.
fn return_type(signature: &str) -> &str {
    signature.rsplit_once("->").map_or("", |(_, r)| r.trim())
}

fn check_rust_fn(file: &str, f: &RustFn, failures: &mut Vec<String>) {
    let params = signature_params(&f.signature);
    if names_a_seed(params) {
        failures.push(format!("{file}: `{}` takes a seed: ({params})", f.name));
    }
    let ret = return_type(&f.signature);
    let bare = [
        "String",
        "Result<String,",
        "Vec<u8>",
        "Result<Vec<u8>,",
        "[u8; 32]",
    ]
    .iter()
    .any(|t| ret.replace(' ', "").starts_with(&t.replace(' ', "")));
    if bare && !JSON_ANSWERS.iter().any(|(n, _)| *n == f.name) {
        failures.push(format!(
            "{file}: `{}` answers a bare string or bytes ({ret}) — a PUK export answers a record or JSON with no seed",
            f.name
        ));
    }
    // A JSON key or a hex-encoded value naming a seed in the answer.
    let body = f.body.to_ascii_lowercase();
    if body.contains("\"seed") || body.contains("encode(seed") || body.contains("encode(&seed") {
        failures.push(format!("{file}: `{}` puts a seed in its answer", f.name));
    }
}

/// The parameter list of a Rust signature (text between the outer parens).
fn signature_params(signature: &str) -> &str {
    let open = signature.find('(').unwrap_or(0);
    let close = signature.rfind(')').unwrap_or(signature.len());
    &signature[open + 1..close.max(open + 1)]
}

#[test]
fn no_rust_puk_export_takes_or_returns_a_seed() {
    let mut failures = Vec::new();
    let mut seen = Vec::new();
    for (file, marker) in [
        ("packages/crypto/src/ffi_v3.rs", "#[uniffi::export]"),
        ("packages/crypto/src/ffi.rs", "#[uniffi::export]"),
        ("packages/crypto/src/ffi_server.rs", "extern \"C\""),
        ("apps/desktop/src/crypto.rs", "#[tauri::command]"),
    ] {
        for f in exported_fns(&read(file), marker) {
            if is_puk(&f.name) {
                check_rust_fn(file, &f, &mut failures);
                seen.push(f.name);
            }
        }
    }
    // The scan must reach the entry points it guards, or it passes vacuously.
    for want in [
        "mobile_puk_create",
        "mobile_puk_rotate",
        "mobile_puk_unwrap_seed",
        "mobile_puk_owed_envelope",
        "mobile_puk_check_envelope",
        "puk_create_from_state",
        "puk_rotate_from_state",
        "puk_unwrap_seed_from_state",
        "puk_owed_envelope_from_state",
        "puk_check_envelope_from_state",
    ] {
        assert!(
            seen.iter().any(|s| s == want),
            "the scan no longer finds `{want}` — fix the scan, not the export ({seen:?})"
        );
    }
    for (name, reason) in JSON_ANSWERS {
        assert!(
            seen.iter().any(|s| s == name),
            "`{name}` ({reason}) is gone — drop it from JSON_ANSWERS"
        );
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

// ── Every host-facing open, whatever it is named ─────────────────────
//
// A seed does not need a PUK-named function to cross: before #4047's second
// round the server's generic `ffi_shape_open` returned a `PukSeed` plaintext
// to any caller holding the key, and the desktop's `recovery_group_decrypt`
// returned the recovery group's PUK seed to the webview as hex. So every
// exported function in a host-facing file that opens an HPKE envelope by
// shape is checked here, not only the ones whose name says "puk".

/// The calls that open an HPKE envelope by shape in a host-facing file.
const SHAPE_OPENS: &[&str] = &[
    "shape::open_from(",
    "shape::open_from_hex(",
    "shape::open_key_from(",
    ".shape_open(",
    ".shape_open_for_webview(",
    "puk::open_puk_seed(",
];

/// The shapes whose plaintext is a PUK seed (`Shape::holds_puk_seed`).
const SEED_SHAPES: &[&str] = &["PukSeed", "RecoveryPukSeed"];

/// Whether `body` refuses a caller-chosen seed shape before it opens one:
/// the crate's rule (`shape.holds_puk_seed()`), the desktop's webview
/// allow-list (`shape_open_for_webview`, checked below to name no seed
/// shape), or a guard admitting exactly one shape that is not a seed shape
/// (`if shape != Shape::PushWake`).
fn refuses_seed_shapes(body: &str) -> bool {
    if body.contains("shape.holds_puk_seed()") || body.contains(".shape_open_for_webview(") {
        return true;
    }
    body.match_indices("shape != Shape::").any(|(at, m)| {
        let name: String = body[at + m.len()..]
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect();
        !name.is_empty() && !SEED_SHAPES.contains(&name.as_str())
    })
}

/// Check one exported function that may open an envelope by shape. Returns
/// whether it opens one.
fn check_shape_open(file: &str, f: &RustFn, failures: &mut Vec<String>) -> bool {
    if !SHAPE_OPENS.iter().any(|t| f.body.contains(t)) {
        return false;
    }
    // The shape is the caller's choice: a seed shape must be refused.
    if signature_params(&f.signature).contains("shape") && !refuses_seed_shapes(&f.body) {
        failures.push(format!(
            "{file}: `{}` opens a caller-chosen shape without refusing the PUK seed shapes (Shape::holds_puk_seed)",
            f.name
        ));
    }
    // The function opens a seed itself: the seed may only go into a Rust
    // session, so the answer can be neither a bare string or bytes nor, on the
    // server's C ABI, anything at all.
    let opens_a_seed = f.body.contains("puk::open_puk_seed(")
        || SEED_SHAPES.iter().any(|s| {
            f.body.contains(&format!("Shape::{s},")) || f.body.contains(&format!("Shape::{s})"))
        });
    if opens_a_seed {
        let ret = return_type(&f.signature).replace(' ', "");
        let bare = [
            "String",
            "Result<String,",
            "Vec<u8>",
            "Result<Vec<u8>,",
            "[u8;32]",
            "Result<serde_json::Value,",
        ]
        .iter()
        .any(|t| ret.starts_with(t));
        if file.ends_with("ffi_server.rs") {
            failures.push(format!(
                "{file}: `{}` opens a PUK seed — the server never holds one",
                f.name
            ));
        } else if bare {
            failures.push(format!(
                "{file}: `{}` opens a PUK seed and answers {ret} — the seed goes into the Rust session, never the answer",
                f.name
            ));
        }
    }
    true
}

/// The host-facing files and the marker that exports a function from each.
const HOST_EXPORTS: &[(&str, &str)] = &[
    ("packages/crypto/src/ffi_v3.rs", "#[uniffi::export]"),
    ("packages/crypto/src/ffi.rs", "#[uniffi::export]"),
    ("packages/crypto/src/ffi_server.rs", "extern \"C\""),
    ("apps/desktop/src/crypto.rs", "#[tauri::command]"),
];

/// The body of the first `fn {name}(` in `src`, braces included.
fn fn_body<'a>(src: &'a str, name: &str) -> Option<&'a str> {
    let at = src.find(&format!("fn {name}("))?;
    let open = at + src[at..].find('{')?;
    let mut depth = 0usize;
    for (i, c) in src[open..].char_indices() {
        match c {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(&src[open..=open + i]);
                }
            }
            _ => {}
        }
    }
    None
}

/// `f` with the bodies of the `state.` / `self.` methods it calls appended,
/// one level deep: a Tauri command that hands its work to a `CryptoState`
/// method (`state.load_recovery_puk_seed(…)`) opens what that method opens.
fn with_methods(src: &str, mut f: RustFn) -> RustFn {
    let mut extra = String::new();
    for recv in ["state.", "self."] {
        for (at, _) in f.body.match_indices(recv) {
            let name: String = f.body[at + recv.len()..]
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            if f.body[at + recv.len() + name.len()..].starts_with('(') {
                if let Some(body) = fn_body(src, &name) {
                    extra.push_str(body);
                }
            }
        }
    }
    f.body.push_str(&extra);
    f
}

#[test]
fn no_host_facing_open_answers_a_seed_shape() {
    let mut failures = Vec::new();
    let mut openers = Vec::new();
    for (file, marker) in HOST_EXPORTS {
        let src = read(file);
        for f in exported_fns(&src, marker) {
            let f = with_methods(&src, f);
            if check_shape_open(file, &f, &mut failures) {
                openers.push(f.name);
            }
        }
    }
    // The scan must reach the opens it guards, or it passes vacuously.
    for want in [
        "ffi_shape_open",
        "mobile_shape_open",
        "mobile_open_sealed_content",
        "mobile_shape_open_with_wake_key",
        "mobile_puk_unwrap_seed",
        "shape_open_from_state",
        "puk_unwrap_seed_from_state",
        "recovery_group_load_puk_seed",
    ] {
        assert!(
            openers.iter().any(|s| s == want),
            "the scan no longer sees `{want}` open an envelope — fix the scan, not the export ({openers:?})"
        );
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// The desktop's webview open admits only its allow-list, and the allow-list
/// names no seed shape — what makes `.shape_open_for_webview(` a refusal above.
#[test]
fn the_desktop_webview_allow_list_names_no_seed_shape() {
    let desktop = read("apps/desktop/src/crypto.rs");
    let list = declaration(&desktop, "const WEBVIEW_OPENABLE_SHAPES", "];")
        .expect("apps/desktop/src/crypto.rs has no WEBVIEW_OPENABLE_SHAPES");
    assert!(
        list.contains("Shape::"),
        "read no shapes from the allow-list: {list}"
    );
    for seed in SEED_SHAPES {
        assert!(
            !list.contains(&format!("Shape::{seed},"))
                && !list.contains(&format!("Shape::{seed}\n")),
            "WEBVIEW_OPENABLE_SHAPES names Shape::{seed}"
        );
    }
    let helper = declaration(&desktop, "fn shape_open_for_webview(", "\n    }\n")
        .expect("CryptoState has no shape_open_for_webview");
    let check = helper
        .find("require_webview_openable(shape)?")
        .expect("shape_open_for_webview no longer checks the allow-list");
    let open = helper
        .find("self.shape_open(")
        .expect("shape_open_for_webview no longer opens through shape_open");
    assert!(
        check < open,
        "shape_open_for_webview opens before it checks the allow-list"
    );
    let require = declaration(&desktop, "fn require_webview_openable(", "\n}\n")
        .expect("no require_webview_openable");
    assert!(require.contains("WEBVIEW_OPENABLE_SHAPES.contains(&shape)"));
}

/// The records a PUK binding returns. None of them may carry a seed.
const PUK_RECORDS: &[&str] = &[
    "PukState",
    "RotatePukResult",
    "DevicePukEnvelope",
    "OwedPukEnvelope",
    "ServedPukEnvelope",
];

/// The text of the declaration `start` opens, up to the line that closes it.
fn declaration<'a>(text: &'a str, start: &str, close: &str) -> Option<&'a str> {
    let at = text.find(start)?;
    let rest = &text[at..];
    Some(&rest[..rest.find(close)?])
}

#[test]
fn no_tracked_binding_exposes_a_seed() {
    let kotlin = read("apps/android/app/src/main/java/org/llamenos/core/llamenos_core.kt");
    let swift = read("packages/crypto/bindings/swift/LlamenosCore.swift");
    let mut failures = Vec::new();
    let mut found = 0;

    for line in kotlin.lines().filter(|l| l.contains("fun `mobilePuk")) {
        found += 1;
        // After the backquoted name: `@Throws(…)` opens a paren before it.
        let decl = &line[line.find("fun `mobilePuk").unwrap() + 5..];
        let decl = &decl[decl.find('`').unwrap()..];
        let params = &decl[decl.find('(').unwrap()..decl.rfind(')').unwrap()];
        if names_a_seed(params) {
            failures.push(format!("Kotlin: {}", line.trim()));
        }
        let ret = decl.rsplit_once("):").map_or("", |(_, r)| r.trim());
        if ret.starts_with("kotlin.String") && !line.contains("fun `mobilePukCreate`(") {
            failures.push(format!("Kotlin answers a bare string: {}", line.trim()));
        }
    }
    for line in swift
        .lines()
        .filter(|l| l.starts_with("public func mobilePuk"))
    {
        found += 1;
        // `public func mobilePuk<Name>(` — the name ends at the first paren.
        let params = &line[line.find('(').unwrap()..line.find(')').unwrap()];
        if names_a_seed(params) {
            failures.push(format!("Swift: {}", line.trim()));
        }
        let ret = line.rsplit_once("->").map_or("", |(_, r)| r.trim());
        if ret.starts_with("String") && !line.starts_with("public func mobilePukCreate(") {
            failures.push(format!("Swift answers a bare string: {}", line.trim()));
        }
    }
    assert!(
        found >= 10,
        "found {found} mobilePuk functions across both bindings — the scan is broken"
    );

    for record in PUK_RECORDS {
        let kt = declaration(&kotlin, &format!("data class {record} ("), "\n)")
            .unwrap_or_else(|| panic!("Kotlin binding has no `data class {record}`"));
        let sw = declaration(
            &swift,
            &format!("public struct {record}:"),
            "// Default memberwise",
        )
        .unwrap_or_else(|| panic!("Swift binding has no `struct {record}`"));
        // Stored fields only: doc comments may say "seed" ("sealing the new seed").
        for (lang, decl, field_start) in [("Kotlin", kt, "val "), ("Swift", sw, "public let ")] {
            let fields: Vec<&str> = decl
                .lines()
                .map(str::trim)
                .filter(|l| l.starts_with(field_start))
                .collect();
            assert!(
                !fields.is_empty(),
                "{lang} {record}: no fields read — the scan is broken"
            );
            for field in fields {
                if names_a_seed(field) {
                    failures.push(format!("{lang} {record}: {field}"));
                }
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// The scan rejects the shapes #4041 removed, so it cannot pass by reading
/// nothing.
#[test]
fn the_scan_rejects_the_seed_crossings_it_was_written_for() {
    let before = r#"
#[uniffi::export]
pub fn mobile_puk_create(chain_json: String) -> Result<String, CryptoError> {
    let result = serde_json::json!({ "seedHex": hex::encode(seed) });
}

#[uniffi::export]
pub fn mobile_puk_rotate(
    old_seed_hex: String,
    old_gen: u32,
) -> Result<RotatePukResult, CryptoError> {
    rotate()
}

#[uniffi::export]
pub fn mobile_puk_unwrap_seed(envelope: HpkeEnvelope) -> Result<String, CryptoError> {
    Ok(hex::encode(seed.as_ref()))
}

/// Derive.
#[uniffi::export]
pub fn mobile_puk_derive_state(seed_hex: String, generation: u32) -> Result<PukState, CryptoError> {
    derive()
}
"#;
    let mut failures = Vec::new();
    for f in exported_fns(before, "#[uniffi::export]") {
        check_rust_fn("before", &f, &mut failures);
    }
    let server_before = r#"
/// Open.
#[no_mangle]
pub extern "C" fn ffi_shape_open(
    shape: u8,
    secret_key: *const u8,
    out: *mut u8,
) -> i32 {
    let shape = match crate::shape::Shape::from_u8(shape) { Ok(s) => s, Err(e) => return -5 };
    let plaintext = match crate::shape::open_from(&sk, shape, &fields, &env) { Ok(pt) => pt, Err(e) => return -1 };
    0
}
"#;
    for f in exported_fns(server_before, "extern \"C\"") {
        assert!(check_shape_open("ffi_server.rs", &f, &mut failures));
    }
    let desktop_before = r#"
#[tauri::command]
pub fn recovery_group_decrypt(
    state: tauri::State<'_, CryptoState>,
    ciphertext_hex: String,
) -> Result<String, String> {
    let plaintext =
        shape::open_from(&secret, Shape::RecoveryPukSeed, &[], &envelope).map_err(crypto_err)?;
    Ok(hex::encode(&*plaintext))
}

#[tauri::command]
pub fn shape_open_from_state(
    state: tauri::State<'_, CryptoState>,
    shape: Shape,
) -> Result<String, String> {
    Ok(hex::encode(&*state.shape_open(shape, &aad_fields, &envelope)?))
}
"#;
    for f in exported_fns(desktop_before, "#[tauri::command]") {
        assert!(check_shape_open("crypto.rs", &f, &mut failures));
    }
    let text = failures.join("\n");
    for want in [
        "`ffi_shape_open` opens a caller-chosen shape without refusing",
        "`recovery_group_decrypt` opens a PUK seed and answers Result<String,String>",
        "`shape_open_from_state` opens a caller-chosen shape without refusing",
        "`mobile_puk_create` puts a seed in its answer",
        "`mobile_puk_rotate` takes a seed",
        "`mobile_puk_unwrap_seed` answers a bare string",
        "`mobile_puk_unwrap_seed` puts a seed in its answer",
        "`mobile_puk_derive_state` takes a seed",
    ] {
        assert!(text.contains(want), "missed: {want}\n{text}");
    }
}

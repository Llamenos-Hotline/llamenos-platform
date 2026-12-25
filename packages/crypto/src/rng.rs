//! The crate's one door to the operating system's random number generator.
//!
//! An OS RNG failure (`getrandom` refusing: a sandbox that closes
//! `/dev/urandom`, an early-boot kernel, an exhausted descriptor table) is a
//! recoverable runtime condition for the caller, never a reason to abort the
//! process. A panic that unwinds across a UniFFI, C-ABI or Tauri IPC boundary
//! takes the whole app with it (#4082, the class #4052 removed from the KEK
//! derivation). So no code path in this crate calls `getrandom(..).expect(..)`:
//! it calls [`fill`] / [`array`] and propagates the [`CryptoError`], and the
//! `no_panicking_rng_calls` test below fails if a non-test line says otherwise.
//!
//! The one place a failure cannot be returned at the call site is a third-party
//! API that demands an infallible RNG (`hpke`'s `CryptoRng` is bound to
//! `Error = Infallible`). [`OsRng`] serves those: it LATCHES the failure and
//! [`with_os_rng`] closes the operation, turning a latched failure into the
//! error and discarding whatever the operation produced.
//!
//! An [`OsRng`] cannot exist outside [`with_os_rng`]: it has no `Default`, its
//! constructor is private to this module and `finish` is private too, so no
//! module can build one, use it, and drop it without the failure being checked
//! (an unchecked one would hand out zero-derived keys).

use crate::errors::CryptoError;

fn failure(e: impl std::fmt::Display) -> CryptoError {
    CryptoError::EncryptionFailed(format!(
        "operating system random number generator failed: {e}"
    ))
}

/// Fill `buf` from the OS RNG.
pub(crate) fn fill(buf: &mut [u8]) -> Result<(), CryptoError> {
    getrandom::getrandom(buf).map_err(failure)
}

/// `N` fresh random bytes.
pub(crate) fn array<const N: usize>() -> Result<[u8; N], CryptoError> {
    let mut out = [0u8; N];
    fill(&mut out)?;
    Ok(out)
}

/// An OS-backed RNG for APIs that require an infallible one.
///
/// On a failure it records it and fills with zeros, so the value produced by
/// the surrounding operation is meaningless. Only [`with_os_rng`] can make one
/// and it closes it, so the failure always replaces the operation's result.
pub struct OsRng {
    failed: Option<getrandom::Error>,
}

impl OsRng {
    fn new() -> Self {
        Self { failed: None }
    }

    fn fill(&mut self, dest: &mut [u8]) {
        if self.failed.is_some() {
            dest.fill(0);
        } else if let Err(e) = getrandom::getrandom(dest) {
            self.failed = Some(e);
            dest.fill(0);
        }
    }

    /// The operation's result, unless the RNG failed under it, in which case
    /// the RNG failure replaces it (the result was derived from zeros).
    fn finish<T>(self, result: Result<T, CryptoError>) -> Result<T, CryptoError> {
        match self.failed {
            Some(e) => Err(failure(e)),
            None => result,
        }
    }
}

impl hpke::rand_core::TryRng for OsRng {
    type Error = core::convert::Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Self::Error> {
        let mut buf = [0u8; 4];
        self.fill(&mut buf);
        Ok(u32::from_le_bytes(buf))
    }
    fn try_next_u64(&mut self) -> Result<u64, Self::Error> {
        let mut buf = [0u8; 8];
        self.fill(&mut buf);
        Ok(u64::from_le_bytes(buf))
    }
    fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), Self::Error> {
        self.fill(dest);
        Ok(())
    }
}
impl hpke::rand_core::TryCryptoRng for OsRng {}

/// Run `op` with an [`OsRng`] and close it: an RNG failure anywhere inside
/// `op` becomes the returned error, whatever `op` itself returned.
pub(crate) fn with_os_rng<T>(
    op: impl FnOnce(&mut OsRng) -> Result<T, CryptoError>,
) -> Result<T, CryptoError> {
    let mut rng = OsRng::new();
    let result = op(&mut rng);
    rng.finish(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn latched_failure_replaces_the_result() {
        let mut rng = OsRng {
            failed: Some(getrandom::Error::UNSUPPORTED),
        };
        let mut buf = [0xffu8; 8];
        rng.fill(&mut buf);
        assert_eq!(
            buf, [0u8; 8],
            "a failed RNG hands out zeros, never stale bytes"
        );
        let err = rng.finish::<u8>(Ok(7)).unwrap_err();
        assert!(
            matches!(err, CryptoError::EncryptionFailed(m) if m.contains("random number generator"))
        );
    }

    #[test]
    fn healthy_rng_passes_the_result_through() {
        assert_eq!(with_os_rng(|_| Ok(7u8)).unwrap(), 7);
        assert_eq!(
            with_os_rng(|r| {
                let mut b = [0u8; 16];
                hpke::rand_core::TryRng::try_fill_bytes(r, &mut b).unwrap();
                Ok(b)
            })
            .unwrap()
            .len(),
            16
        );
    }

    #[test]
    fn operations_error_is_kept_when_the_rng_is_healthy() {
        let err = with_os_rng::<()>(|_| Err(CryptoError::InvalidPin)).unwrap_err();
        assert!(matches!(err, CryptoError::InvalidPin));
    }

    /// The production lines of `text`: everything except `#[cfg(test)]` modules
    /// (an inline one runs to its closing column-0 `}`; `mod x;` is one line).
    /// A `#[cfg(test)]` on anything else (a `use`, a `fn`) is test-only code
    /// too but is KEPT: scanning it can only make the guard stricter, and
    /// stopping at it would hide the production code that follows (#4082).
    fn production_lines(text: &str) -> Vec<(usize, &str)> {
        let lines: Vec<&str> = text.lines().collect();
        let mut out = Vec::new();
        let mut i = 0;
        while i < lines.len() {
            if lines[i] == "#[cfg(test)]" {
                // The item this attribute introduces, past any further attributes.
                let mut j = i + 1;
                while j < lines.len() && lines[j].starts_with("#[") {
                    j += 1;
                }
                let item = lines.get(j).copied().unwrap_or("");
                let item = item
                    .strip_prefix("pub(crate) ")
                    .or_else(|| item.strip_prefix("pub "))
                    .unwrap_or(item);
                if item.starts_with("mod ") {
                    if lines[j].ends_with(';') {
                        i = j + 1;
                    } else {
                        let mut k = j + 1;
                        while k < lines.len() && lines[k] != "}" {
                            k += 1;
                        }
                        i = k + 1;
                    }
                    continue;
                }
            }
            out.push((i + 1, lines[i]));
            i += 1;
        }
        out
    }

    fn production_files() -> Vec<std::path::PathBuf> {
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        std::fs::read_dir(&src)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| p.extension().is_some_and(|e| e == "rs") && !p.ends_with("rng.rs"))
            // Vector files are test-only modules, declared `#[cfg(test)]` in lib.rs.
            .filter(|p| !lib_declares_test_only(p))
            .collect()
    }

    /// The guard (#4082): no non-test line of the crate may turn a `getrandom`
    /// or `OsRng` failure into a panic. It reads the source, so it holds
    /// without a clippy run, and `#[allow]` cannot silence it.
    #[test]
    fn no_panicking_rng_calls() {
        let mut hits = Vec::new();
        for path in production_files() {
            let text = std::fs::read_to_string(&path).unwrap();
            let mut call = String::new();
            for (n, line) in production_lines(&text) {
                let t = line.trim();
                if t.starts_with("//") {
                    continue;
                }
                // A call may be split over lines: join until the statement ends.
                call.push_str(t);
                if t.ends_with(';') || t.ends_with('{') || t.ends_with('}') || t.ends_with(',') {
                    let c = std::mem::take(&mut call);
                    let c = c.replace(' ', "");
                    let rng_call = c.contains("getrandom::getrandom(")
                        || c.contains("OsRng.gen")
                        || c.contains("OsRng.fill")
                        || c.contains("OsRng.next");
                    let panics = c.contains(").expect(")
                        || c.contains(").unwrap()")
                        || c.contains(").unwrap_or_else(|_|panic");
                    if rng_call && panics {
                        hits.push(format!("{}:{}: {c}", path.display(), n));
                    }
                }
            }
        }
        assert!(
            hits.is_empty(),
            "an RNG failure must be returned as a CryptoError, never a panic (#4082):\n{}",
            hits.join("\n")
        );
    }

    /// The guard must READ production code that sits after a test-only `use` or
    /// `fn` (an earlier version stopped at the first `#[cfg(test)]` and skipped
    /// most of these files), and must NOT read the test modules.
    #[test]
    fn the_guard_reaches_production_code_past_test_only_items() {
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        for (file, production_line, test_line) in [
            (
                "puk.rs",
                "pub fn derive_puk_subkeys(",
                "fn x25519(d: &DeviceSecrets)",
            ),
            (
                "ffi_v3.rs",
                "pub fn mobile_shape_open_with_wake_key(",
                "mod stored_record_vector_tests",
            ),
            (
                "hub_chain.rs",
                "pub fn sign_intent_with_signing_key_json(",
                "mod invite_tests",
            ),
        ] {
            let text = std::fs::read_to_string(src.join(file)).unwrap();
            let kept = production_lines(&text);
            assert!(
                kept.iter().any(|(_, l)| l.contains(production_line)),
                "{file}: the guard no longer reads `{production_line}`"
            );
            assert!(
                !kept.iter().any(|(_, l)| l.contains(test_line)),
                "{file}: the guard reads test module `{test_line}`"
            );
        }
    }

    fn lib_declares_test_only(path: &std::path::Path) -> bool {
        matches!(
            path.file_stem().and_then(|s| s.to_str()),
            Some("vectors" | "v2_vectors" | "hub_chain_vectors")
        )
    }
}

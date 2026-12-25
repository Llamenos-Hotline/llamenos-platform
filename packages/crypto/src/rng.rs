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
//! the caller must close the operation with [`OsRng::finish`], which turns a
//! latched failure into the error and discards whatever the operation produced.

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
/// the surrounding operation is meaningless; [`OsRng::finish`] must therefore
/// be the last thing the operation does, and its result is the operation's
/// result. Use [`with_os_rng`] rather than constructing one by hand.
#[derive(Default)]
pub struct OsRng {
    failed: Option<getrandom::Error>,
}

impl OsRng {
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
    pub fn finish<T>(self, result: Result<T, CryptoError>) -> Result<T, CryptoError> {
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
    let mut rng = OsRng::default();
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

    /// The guard (#4082): no non-test line of the crate may turn a `getrandom`
    /// or `OsRng` failure into a panic. It reads the source, so it holds
    /// without a clippy run, and `#[allow]` cannot silence it.
    #[test]
    fn no_panicking_rng_calls() {
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut hits = Vec::new();
        for entry in std::fs::read_dir(&src).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_none_or(|e| e != "rs") || path.ends_with("rng.rs") {
                continue;
            }
            let text = std::fs::read_to_string(&path).unwrap();
            // Everything before the first `#[cfg(test)]` is production code
            // (test modules sit at the end of every file; vector files are
            // test-only modules, declared `#[cfg(test)]` in lib.rs).
            if lib_declares_test_only(&path) {
                continue;
            }
            let production = text.split("\n#[cfg(test)]").next().unwrap_or(&text);
            let mut call = String::new();
            for (i, line) in production.lines().enumerate() {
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
                        hits.push(format!("{}:{}: {c}", path.display(), i + 1));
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

    fn lib_declares_test_only(path: &std::path::Path) -> bool {
        matches!(
            path.file_stem().and_then(|s| s.to_str()),
            Some("vectors" | "v2_vectors" | "hub_chain_vectors")
        )
    }
}

//! Keep the desktop process's memory out of crash dumps (#3402 review).
//!
//! The device keys and — with in-app audio — the SIP password and TURN
//! credential live in this process's memory while it runs. A crash dump is a
//! copy of that memory on disk, readable by anything the user's account can
//! read and by whoever images the disk later. Dumps are therefore suppressed
//! for the shipped app. See `docs/security/PROCESS_MEMORY.md`.
//!
//! Two controls, because neither is enough alone:
//! - `PR_SET_DUMPABLE=0` (Linux). The kernel never dumps a non-dumpable
//!   process, whatever `core_pattern` says. `RLIMIT_CORE` does NOT do this on a
//!   host whose `core_pattern` pipes to a handler such as systemd-coredump —
//!   the common desktop case — where a dump is written with the limit at 0.
//! - `RLIMIT_CORE=0` (Linux, macOS), soft and hard, inherited by children. It
//!   is what stops a plain-file dump, and the one control on macOS.
//!
//! Windows has no in-process equivalent: that platform's dump policy is the
//! machine's Windows Error Reporting configuration, and is recorded as an
//! accepted risk in the document above rather than papered over here.
//!
//! The constants and the two libc functions are declared by hand: both are
//! stable kernel/libc ABI, and a `libc` dependency would change the lockfile
//! for two calls. The Linux values are verified against the kernel by the test
//! below, which reads them back.

#[cfg(all(
    any(target_os = "linux", target_os = "macos"),
    target_pointer_width = "64"
))]
mod sys {
    use std::os::raw::{c_int, c_ulong};

    /// `struct rlimit` with a 64-bit `rlim_t` (Linux and macOS, 64-bit).
    #[repr(C)]
    pub struct Rlimit {
        pub rlim_cur: u64,
        pub rlim_max: u64,
    }

    /// `RLIMIT_CORE`: 4 on Linux and on macOS.
    pub const RLIMIT_CORE: c_int = 4;

    unsafe extern "C" {
        pub fn setrlimit(resource: c_int, rlim: *const Rlimit) -> c_int;
        #[cfg(test)]
        pub fn getrlimit(resource: c_int, rlim: *mut Rlimit) -> c_int;
    }

    #[cfg(all(test, target_os = "linux"))]
    pub const PR_GET_DUMPABLE: c_int = 3;
    #[cfg(target_os = "linux")]
    pub const PR_SET_DUMPABLE: c_int = 4;

    #[cfg(target_os = "linux")]
    unsafe extern "C" {
        pub fn prctl(option: c_int, ...) -> c_int;
    }

    #[cfg(target_os = "linux")]
    pub fn set_non_dumpable() -> Result<(), String> {
        // SAFETY: prctl(PR_SET_DUMPABLE, 0) reads no memory through its arguments.
        let rc = unsafe { prctl(PR_SET_DUMPABLE, 0 as c_ulong) };
        if rc == 0 {
            Ok(())
        } else {
            Err(format!(
                "prctl(PR_SET_DUMPABLE) failed: {}",
                std::io::Error::last_os_error()
            ))
        }
    }

    #[cfg(all(test, target_os = "linux"))]
    pub fn is_dumpable() -> bool {
        // SAFETY: PR_GET_DUMPABLE takes no pointer arguments.
        unsafe { prctl(PR_GET_DUMPABLE, 0 as c_ulong) == 1 }
    }

    #[cfg(not(target_os = "linux"))]
    pub fn set_non_dumpable() -> Result<(), String> {
        Ok(())
    }
}

/// Suppress crash dumps for this process and its children. Each control is
/// attempted regardless of the other; the error names whichever failed.
#[cfg(all(
    any(target_os = "linux", target_os = "macos"),
    target_pointer_width = "64"
))]
pub fn forbid_core_dumps() -> Result<(), String> {
    let limit = sys::Rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: `limit` is a live, correctly laid out `struct rlimit`.
    let rlimit = if unsafe { sys::setrlimit(sys::RLIMIT_CORE, &limit) } == 0 {
        Ok(())
    } else {
        Err(format!(
            "setrlimit(RLIMIT_CORE) failed: {}",
            std::io::Error::last_os_error()
        ))
    };
    let dumpable = sys::set_non_dumpable();
    rlimit.and(dumpable)
}

/// Platforms with no in-process control (see the module docs).
#[cfg(not(all(
    any(target_os = "linux", target_os = "macos"),
    target_pointer_width = "64"
)))]
pub fn forbid_core_dumps() -> Result<(), String> {
    Ok(())
}

#[cfg(all(
    test,
    any(target_os = "linux", target_os = "macos"),
    target_pointer_width = "64"
))]
mod tests {
    use super::*;

    #[test]
    fn the_process_reports_no_core_dump_after_hardening() {
        forbid_core_dumps().unwrap();

        let mut limit = sys::Rlimit {
            rlim_cur: u64::MAX,
            rlim_max: u64::MAX,
        };
        // SAFETY: `limit` is a live, correctly laid out `struct rlimit`.
        assert_eq!(unsafe { sys::getrlimit(sys::RLIMIT_CORE, &mut limit) }, 0);
        assert_eq!(
            (limit.rlim_cur, limit.rlim_max),
            (0, 0),
            "no core file, and none can be re-enabled"
        );

        #[cfg(target_os = "linux")]
        assert!(!sys::is_dumpable(), "the kernel will not dump this process");
    }
}
